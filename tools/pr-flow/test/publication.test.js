import { execFileSync } from 'node:child_process'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-publish-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
process.env.PATH = home + path.delimiter + process.env.PATH
const { addedLines, changedLines, publicationDiff, verified, payload, reviewPolicy, draftMismatch } = await import('../review-publication.js')
const { snapshot, advance, resolve, reply, reconcileReplies, draftComments } = await import('../github.js')
const { jobFile, persist, processSnapshot, tickOne } = await import('../watcher.js')
const { baseWaitReason } = await import('../corrections.js')
const { config, save, read, git, hash, files, state } = await import('../store.js')
const group = (nodes) => ({ nodes, totalCount: nodes.length })
const candidate = {
  id: 'a',
  file: 'one.js',
  line: 1,
  issue: 'Missing guard',
  severity: 'high',
  reviewers: ['engineering', 'security'],
}
const decision = {
  id: 'a',
  line: 1,
  issue: 'Missing guard',
  evidence: 'Throws on null',
  fix: 'Guard the input',
  verdict: 'publish',
}
test('only verified, actionable findings anchored on added lines become threads', () => {
  const lines = addedLines(
    'diff --git a/one.js b/one.js\n--- a/one.js\n+++ b/one.js\n@@ -1 +1,2 @@\n+code\n context\n@@ -7 +8 @@\n-old\n+new',
  )
  assert.deepEqual([...lines.get('one.js')], [1, 8])
  const findings = verified(
    [candidate, { ...candidate, id: 'b' }, { ...candidate, id: 'c' }],
    {
      decisions: [
        decision,
        { ...decision, id: 'b', verdict: 'duplicate' },
        { ...decision, id: 'c', verdict: 'unsupported' },
      ],
    },
    lines,
  )
  const body = payload({ head: 'abc' }, findings, ['engineering', 'security'], 2, 'id', false)
  assert.equal(body.comments.length, 1)
  assert.equal(body.comments[0].side, 'RIGHT')
  assert.match(body.comments[0].body, /🟠.*engineering \+ security/)
  assert.match(body.body, /Round 2/)
  assert.doesNotMatch(body.body, /Missing guard/)
  assert.throws(
    () => verified([candidate], { decisions: [{ ...decision, line: 2 }] }, lines),
    /anchor/,
  )
  assert.throws(() => verified([candidate], { decisions: [] }, lines), /Incomplete/)
  assert.equal(payload({ head: 'abc' }, [], [], 1, 'id', false).comments, undefined)
})
const fake = (name, body) =>
  fs.writeFileSync(
    home + '/' + name,
    '#!/usr/bin/env node\n' +
      `const fs=require('fs'),home=process.env.PR_FLOW_HOME,log=v=>console.log(JSON.stringify(v)),input=fs.readFileSync(0,'utf8')\n` +
      body,
    { mode: 0o700 },
  )
fake(
  'codex',
  `
const verification=input.includes('Verify each candidate')?JSON.parse(input.trim().split('\\n').at(-1)):null
const candidates=verification?.candidates
if(candidates)fs.writeFileSync(home+'/verification.json',JSON.stringify(verification))
const result = candidates
  ? { decisions: candidates.map(({ id, issue, line, anchorSides }) => ({
      id,
      verdict: anchorSides ? 'publish' : 'unsupported',
      line: anchorSides ? line : 0,
      side: anchorSides?.[0] ?? 'RIGHT',
      issue,
      evidence: anchorSides ? 'Throws on null' : 'No matching changed line',
      fix: anchorSides ? 'Guard the input' : '',
    })) }
  : { findings: [{ file: 'one.js', line: 1, issue: 'Missing guard', severity: 'high' }] }
log({type:'thread.started',model:'test-codex-actual'})
log({item:{type:'agent_message',text:JSON.stringify(result)}})
`,
)
fake(
  'gh',
  `
const pr=JSON.parse(fs.readFileSync(home+'/pr.json')),author={login:'me'}
const cursor=process.argv.find(arg=>arg.startsWith('cursor='))?.slice(7)
if(cursor){
 const {id,field,page,head,viewer,replacement}=pr.pages[cursor]
 if(replacement)fs.writeFileSync(home+'/pr.json',JSON.stringify(replacement))
 const args=field==='reviews'?'(first:100,after:$cursor)':'(last:100,before:$cursor)'
 if(!process.argv.includes('pr='+pr.id)||!process.argv.includes('id='+id)||!process.argv.some(arg=>arg.includes(field+args)))process.exit(1)
 log({data:{viewer:viewer??author,revision:{...pr,headRefOid:head??pr.headRefOid},node:{[field]:page}}})
}else if(process.argv.some(arg=>arg.includes('mergeQueue(branch:'))){
 log({data:{repository:{mergeQueue:pr.queue}}})
}else if(process.argv.some(arg=>arg.includes('enqueuePullRequest'))){
 if(!process.argv.includes('id=PR42')||!process.argv.includes('head=new')||pr.rejectQueue)process.exit(1)
 log({data:{enqueuePullRequest:{mergeQueueEntry:{position:3,state:'QUEUED'}}}})
}else if(process.argv[2]==='run'&&process.argv[3]==='list'){
 log(pr.failedCommits.includes(process.argv[5])?[{databaseId:7,workflowName:'CI',conclusion:'failure'}]:[])
}else if(process.argv[2]==='run'&&process.argv[3]==='view'){
 console.log('CI error')
}else if(process.argv[2]==='pr'&&process.argv[3]==='merge'){
 fs.writeFileSync(home+'/merge',JSON.stringify(process.argv))
}else if(process.argv.some(arg=>arg.includes('addPullRequestReviewThreadReply'))){
 if(pr.rateLimit){console.error('gh: You have exceeded a secondary rate limit (HTTP 403)');process.exit(1)}
 const thread=pr.reviewThreads.nodes.find(t=>process.argv.includes('id='+t.id))
 thread.comments.nodes.push({author,id:'reply',body:process.argv.find(a=>a.startsWith('body=')).slice(5)})
 thread.comments.totalCount++
 if(pr.loseReplyResponse){
   delete pr.loseReplyResponse
   pr.hideReplyOnce=true
   fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
   console.error('Connection reset by peer');process.exit(1)
 }
 fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
 log({data:{}})
}else if(process.argv.some(arg=>arg.includes('resolveReviewThread'))){
 const thread=pr.reviewThreads.nodes.find(t=>process.argv.includes('id='+t.id))
 if(thread.isResolved) throw Error("Thread already resolved")
 if(pr.loseResolveRequest){
   delete pr.loseResolveRequest
   fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
   console.error('Connection reset by peer');process.exit(1)
 }
 thread.isResolved=true
 fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
 if(pr.loseResolveResponse){console.error('Connection reset by peer');process.exit(1)}
 log({data:{resolveReviewThread:{thread:{isResolved:true}}}})
}else if(process.argv.some(arg=>arg.startsWith('query=query DraftComments('))){
 if(!process.argv.includes('graphql')||!process.argv.some(arg=>arg.includes('nodes{id path line body}')))process.exit(1)
 const review=pr.reviews.nodes.find(r=>process.argv.includes('id='+r.id))
 const cursor=process.argv.find(arg=>arg.startsWith('after='))?.slice(6)
 if(pr.draftPages){
   log(pr.draftPages[cursor||'first'])
 }else{
   const nodes=review.comments.map(({path,line,body},i)=>({id:String(i),path,line,body}))
   if(fs.existsSync(home+'/lag')){
     fs.unlinkSync(home+'/lag')
     nodes.pop()
   }
   const start=Number(cursor||0), end=start+100
   if(cursor && pr.moveOnPage){
     pr.baseRefOid='changed'
     fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
   }
   const pageInfo={hasNextPage:end<nodes.length,endCursor:String(end)}
   log({data:{node:{...review,comments:{totalCount:nodes.length,pageInfo,nodes:nodes.slice(start,end)}}}})
 }
}else if(process.argv[3]==='graphql' && input){
 const {query,variables:v}=JSON.parse(input)
 const r=pr.reviews.nodes.find(r=>r.id===v.review && r.state==='PENDING')
 if(!r||!query.includes('pullRequestReviewId:$review'))process.exit(1)
 if(pr.rejectAt===r.comments.length){
   console.log('HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: 150\\r\\nX-GitHub-Request-Id: ABC:123\\r\\n\\r\\n{}')
   console.error('private validation text');process.exit(1)
 }
 if(pr.graphReject){
   console.log('HTTP/2.0 200 OK\\r\\n\\r\\n{"errors":[{"message":"private validation text"}]}')
   console.error('private validation text');process.exit(1)
 }
 const data={}
 for(let i=0;v['p'+i];i++){
   const c={path:v['p'+i],line:v['l'+i],body:v['b'+i],side:v['s'+i]}
   const n=r.comments.length
   r.comments.push(c)
   const root={author,id:'inline'+n,updatedAt:'now',body:c.body,pullRequestReview:{id:r.id,state:'PENDING'}}
   pr.reviewThreads.nodes.push({id:'thread'+n,path:c.path,line:c.line,isResolved:false,comments:{totalCount:1,nodes:[root]}})
   pr.reviewThreads.totalCount++
   data['t'+i]={thread:{id:'thread'+n}}
   if(pr.partial)break
 }
 fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
 if(pr.loseBatch){console.error('Connection reset by peer');process.exit(1)}
 log({data})
}else if(process.argv.some(arg=>arg.endsWith('/comments'))){
 const id=process.argv.find(arg=>arg.endsWith('/comments')).split('/').at(-2)
 const review=pr.reviews.nodes.find(r=>String(r.fullDatabaseId)===id)
 log([review.comments.map(({line,...c})=>({...c,position:155}))])
}else if(process.argv.some(arg=>arg.endsWith('/events'))){
 const id=process.argv.find(arg=>arg.endsWith('/events')).split('/').at(-2)
 const review=pr.reviews.nodes.find(r=>String(r.fullDatabaseId)===id)
 const submission=JSON.parse(input)
 if(review?.state!=='PENDING'||submission.event!=='COMMENT'||submission.body!==review.body)process.exit(1)
 if(pr.badSubmitId){log({id:pr.badSubmitId,state:'COMMENTED'});process.exit(0)}
 if(fs.existsSync(home+'/before-submit')){console.error('Connection reset by peer');process.exit(1)}
 review.state='COMMENTED'
 fs.appendFileSync(home+'/sent',JSON.stringify({...review.payload,...submission})+'\\n')
 for(const thread of pr.reviewThreads.nodes)
   for(const comment of thread.comments.nodes)
     if(comment.pullRequestReview?.id===review.id)comment.pullRequestReview.state='COMMENTED'
 fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
 if(fs.existsSync(home+'/lost-response')){console.error('unexpected end of JSON input');process.exit(1)}
 log({id:Number(id),state:review.state})
}else if(process.argv.includes('POST')){
 const r=JSON.parse(input)
 if(pr.deny){console.log('HTTP/2.0 '+pr.deny+' Denied\\r\\n\\r\\n{}');process.exit(1)}
 if(fs.existsSync(home+'/before-post')){console.log('HTTP/2.0 422 Invalid\\r\\n\\r\\n{}');console.error('private validation text');process.exit(1)}
 if(r.event||pr.reviews.nodes.some(r=>r.state==='PENDING'))process.exit(1)
 const id=42+pr.reviews.totalCount
 pr.reviews.nodes.push({id:'review-'+id,fullDatabaseId:id,commit:{oid:r.commit_id},body:r.body,author,state:'PENDING',comments:r.comments||[],payload:r})
 pr.reviews.totalCount++
 for(const c of r.comments||[]){
   const n=pr.reviewThreads.totalCount
   const root={author,id:n?'inline'+n:'inline',updatedAt:'now',body:c.body,pullRequestReview:{id:'review-'+id,state:'PENDING'}}
   pr.reviewThreads.nodes.push({id:n?'thread'+n:'thread',path:c.path,line:c.line,isResolved:false,comments:{totalCount:1,nodes:[root]}})
   pr.reviewThreads.totalCount++
 }
 fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
 if(fs.existsSync(home+'/disconnect')){console.error('Connection reset by peer');process.exit(1)}
 if(pr.slowCreate) {
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200)
   fs.writeFileSync(home+'/created',String(Date.now()))
 }
 log({id,state:pr.invalidCreate?'COMMENTED':'PENDING'})
}else{
 if(pr.pages && !process.argv.some(arg=>arg.includes('reviews(first:100){totalCount pageInfo{hasNextPage endCursor}')))process.exit(1)
 if(pr.readDenied){console.error('access denied');process.exit(1)}
 if(pr.readOffline){console.error('Connection reset by peer');process.exit(1)}
 if(pr.hideReplyOnce){
   delete pr.hideReplyOnce
   fs.writeFileSync(home+'/pr.json',JSON.stringify(pr))
   for(const thread of pr.reviewThreads.nodes){
     thread.comments.nodes=thread.comments.nodes.filter(c=>c.id!=='reply')
     thread.comments.totalCount=thread.comments.nodes.length
   }
 }
 log({data:{viewer:author,repository:{pullRequest:pr}}})
}
`,
)
test('draft diagnostics distinguish counts, files, lines and edited or misplaced bodies', () => {
  const a = { path: 'a', line: 1, body: 'first' }
  const b = { path: 'b', line: 2, body: 'second' }
  const expected = [a, b]
  assert.equal(draftMismatch(expected, [b, a]), null)
  assert.equal(draftMismatch(expected, [b, { ...a, line: null, position: 1 }]), 'missing file line')
  assert.equal(draftMismatch(expected, [b, { ...a, line: undefined }]), 'missing file line')
  assert.equal(draftMismatch(expected, [a]), 'missing comments')
  assert.equal(draftMismatch(expected, [a, b, b]), 'extra comments')
  assert.equal(draftMismatch(expected, [a, a]), 'file mismatch')
  assert.equal(draftMismatch(expected, [a, { ...b, line: 3 }]), 'line mismatch')
  assert.equal(draftMismatch(expected, [a, { ...b, body: 'edit' }]), 'body mismatch')
  assert.equal(draftMismatch(expected, [{ ...a, body: b.body }, { ...b, body: a.body }]), 'body mismatch')
})

test('draft verification pins the GraphQL review and validates every comment page', async () => {
  const p = { root: home }
  const review = { nodeId: 'draft', head: 'head', bodyHash: hash('summary') }
  const page = (id, next) => ({
    data: {
      node: {
        id: 'draft',
        state: 'PENDING',
        body: 'summary',
        commit: { oid: 'head' },
        comments: {
          totalCount: 2,
          pageInfo: { hasNextPage: Boolean(next), endCursor: next },
          nodes: [{ id, path: 'example.js', line: 42, body: id }],
        },
      },
    },
  })
  const pages = { first: page('a', 'second'), second: page('b') }
  const load = (draftPages) => {
    save(home + '/pr.json', { reviews: group([]), draftPages })
    return draftComments(p, review)
  }
  assert.deepEqual((await load(pages)).map((c) => c.id), ['a', 'b'])
  for (const change of [
    (node) => (node.id = 'other'),
    (node) => (node.state = 'COMMENTED'),
    (node) => (node.body = 'edited'),
    (node) => (node.commit.oid = 'moved'),
    (node) => (node.comments.totalCount = 3),
    (node) => (node.comments.nodes[0].id = 'a'),
    (node) => (node.comments.nodes = []),
    (node) => (node.comments.pageInfo = { hasNextPage: true, endCursor: 'second' }),
  ]) {
    const changed = structuredClone(pages)
    change(changed.second.data.node)
    await assert.rejects(load(changed), /pending/i)
  }
  await assert.rejects(load({ ...pages, second: { errors: [{}] } }), /Incomplete GitHub/)
})

test('an inline review of a renamed file only targets the actual changes', async () => {
  const root = fs.mkdtempSync(path.join(home, 'rename-'))
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.org')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await git(root, 'config', 'diff.renameLimit', '1')
  await git(root, 'config', 'diff.noprefix', 'true')
  fs.mkdirSync(root + '/lib')
  fs.writeFileSync(root + '/lib/old.js', 'lib row\n'.repeat(25))
  fs.writeFileSync(root + '/a"b.js', 'old')
  const rows = Array.from({ length: 20 }, (_, i) => 'line ' + i)
  fs.writeFileSync(root + '/cli', rows.map(x => 'cli ' + x).join('\n'))
  fs.writeFileSync(root + '/pure', 'unchanged')
  fs.writeFileSync(root + '/old name.js', rows.join('\n'))
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'base')
  const base = await git(root, 'rev-parse', 'HEAD')
  const file = 'next [test].js'
  await git(root, 'mv', 'old name.js', file)
  await git(root, 'mv', 'pure', 'moved')
  fs.renameSync(root + '/lib/old.js', root + '/archive.js')
  fs.rmdirSync(root + '/lib')
  fs.writeFileSync(root + '/lib', 'lib row\n'.repeat(25) + 'new')
  fs.writeFileSync(root + '/a"b.js', 'new')
  fs.unlinkSync(root + '/cli')
  fs.mkdirSync(root + '/cli')
  fs.writeFileSync(root + '/cli/index.js', rows.map(x => 'cli ' + x).join('\n') + '\nnew')
  fs.writeFileSync(root + '/cli/other.js', 'unrelated sibling'.repeat(60000))
  rows[2] = 'replacement'
  fs.writeFileSync(root + '/' + file, rows.join('\n'))
  fs.writeFileSync(root + '/other.js', 'unrelated')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'rename and edit')
  const head = await git(root, 'rev-parse', 'HEAD')
  const diff = await publicationDiff(root, { base, head }, [file])
  const { lines, removed } = changedLines(diff)
  assert.deepEqual([...lines.keys()], [file])
  assert.deepEqual([...lines.get(file)], [3])
  assert.deepEqual([...removed.get(file)], [3])
  const pure = changedLines(await publicationDiff(root, { base, head }, ['pure']))
  assert.equal(pure.lines.size + pure.removed.size, 0)
  const quoted = changedLines(await publicationDiff(root, { base, head }, ['a"b.js']))
  assert.deepEqual([...quoted.lines.get('a"b.js')], [1])
  const replacement = changedLines(await publicationDiff(root, { base, head }, ['lib']))
  assert.equal(replacement.lines.get('lib').size, 26)
  const nested = await publicationDiff(root, { base, head }, ['cli/index.js'])
  assert.match(nested, /diff --git a\/cli b\/cli\/index.js/)
  assert.doesNotMatch(nested, /unrelated sibling/)
})

test('rename budget includes its boundary and handles thousands of siblings', async () => {
  const root = fs.mkdtempSync(path.join(home, 'rename-budget-'))
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.org')
  await git(root, 'config', 'user.name', 'Test')
  const write = (command, input) =>
    execFileSync('git', command, { cwd: root, input, encoding: 'utf8' }).trim()
  const blob = write(['hash-object', '-w', '--stdin'], 'content\n')
  const tree = (prefix, n) => write(['mktree'], Array.from({ length: n }, (_, i) =>
    '100644 blob ' + blob + '\t' + prefix + i + '\n').join(''))
  const commit = (id, parent) => git(root, 'commit-tree', id, '-m', 'fixture', ...(parent ? ['-p', parent] : []))
  const base = await commit(tree('old', 1000))
  const head = await commit(tree('new', 1000), base)
  const destinations = Array.from({ length: 1000 }, (_, i) => 'new' + i)
  assert.equal(await publicationDiff(root, { base, head }, destinations), '')
  const over = await commit(tree('new', 1001), base)
  await assert.rejects(publicationDiff(root, { base, head: over }, ['new0']), /budget exceeded/)
  const before = await commit(write(['mktree'], '100644 blob ' + blob + '\tdir\n'))
  const children = tree('child-' + 'x'.repeat(100), 3000)
  const after = await commit(write(['mktree'], '040000 tree ' + children + '\tdir\n'), before)
  const patch = await publicationDiff(root, { base: before, head: after }, ['dir'])
  assert.equal(patch, '')

  const other = write(['hash-object', '-w', '--stdin'], 'deleted file\n')
  const distinct = await commit(write(['mktree'], '100644 blob ' + other + '\tdir\n'))
  const replaced = await commit(write(['mktree'], '040000 tree ' + children + '\tdir\n'), distinct)
  const deletion = await publicationDiff(root, { base: distinct, head: replaced }, ['dir'])
  assert.match(deletion, /-deleted file/)
  assert.doesNotMatch(deletion, /child-/)
  assert.deepEqual([...changedLines(deletion).removed.get('dir')], [1])

  const missing = '1'.repeat(base.length)
  const link = (name) => write(['mktree', '--missing'], '160000 commit ' + missing + '\t' + name + '\n')
  const oldLink = await commit(link('old-module'))
  const newLink = await commit(link('new-module'), oldLink)
  assert.equal(await publicationDiff(root, { base: oldLink, head: newLink }, ['new-module']), '')
})

test('one review during CI, recover uncertain writes and return only open GitHub threads to the original agent', async () => {
  const root = home + '/repo'
  fs.mkdirSync(root)
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.org')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  const tail = 'unchanged line\n'.repeat(12)
  save(root + '/old.js', 'before\n' + tail)
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'base')
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'switch', '-c', 'topic')
  await git(root, 'mv', 'old.js', 'one.js')
  save(root + '/one.js', 'input.foo()\n' + tail)
  await git(root, 'add', 'one.js')
  await git(root, 'commit', '-m', 'test')
  await git(root, 'remote', 'add', 'origin', root)
  const head = await git(root, 'rev-parse', 'HEAD')
  const data = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    headRefName: 'topic',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
  }
  save(home + '/pr.json', data)
  const p = {
    root,
    repo: 'acme/demo',
    key: 'acme/demo#1',
    number: 1,
    branch: 'topic',
    session: 'original',
    metrics: [],
    findings: [],
    requests: [],
    seen: [],
    decisions: [],
    rounds: 0,
    limit: 8,
    intent: 'private intent',
  }
  const c = config()
  c.review.reviewers = { engineering: 'always' }
  const tick = async () => processSnapshot(p, await snapshot(p), c, () => {})
  save(home + '/disconnect', '1')
  await assert.rejects(tick(), /gh failed/)
  assert.deepEqual(read(home + '/verification.json').anchors['one.js'], { RIGHT: [1], LEFT: [1] })
  assert.equal(p.reviewDraft.body.comments[0].line, 1)
  assert.equal(p.reviewDraft.delivery.creates, 1)
  assert.equal(read(home + '/pr.json').reviews.nodes[0].state, 'PENDING')
  assert.ok(p.metrics.some((m) => m.reportedModel === 'test-codex-actual'))
  assert.ok(p.metrics.some((m) => m.exclusiveIds?.length === 1))
  await tick()
  await tick()
  assert.equal(p.status, 'waiting-for-ci')
  assert.equal(p.task, undefined)
  const pr = read(home + '/pr.json')
  pr.commits.nodes[0].commit.statusCheckRollup.state = 'SUCCESS'
  save(home + '/pr.json', pr)
  await tick()
  assert.equal(p.status, 'waiting-for-origin')
  assert.deepEqual(p.findings, [])
  assert.equal(p.task.events.length, 1)
  assert.equal(p.task.events[0].thread, 'thread')
  assert.equal(p.task.events[0].source, 'bot')
  const sent = fs
    .readFileSync(home + '/sent', 'utf8')
    .trim()
    .split('\n')
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /private intent/)
  assert.equal(JSON.parse(sent[0]).commit_id, head)
  assert.equal(JSON.parse(sent[0]).event, 'COMMENT')
  assert.doesNotMatch(sent[0], /QA Swarm/)
  const comment = pr.reviewThreads.nodes[0].comments.nodes[0]
  comment.body = comment.body.replace('PR Flow · ', 'PR Flow · QA Swarm · ')
  save(home + '/pr.json', pr)
  assert.equal((await snapshot(p)).events[0].flowFinding, true)
  pr.reviewThreads.nodes[0].isResolved = true
  save(home + '/pr.json', pr)
  const closed = await snapshot(p)
  assert.equal(closed.events.length, 0)
  assert.equal(closed.flowFindings.length, 1)
  assert.equal(closed.flowReviews.length, 1)
  // Independent review with the same diff. The server stores it but the CLI
  // reports a truncated response. Reconcile from the markers without a retry.
  fs.unlinkSync(home + '/disconnect')
  save(home + '/lost-response', '1')
  save(home + '/pr.json', data)
  const fresh = {
    ...p,
    key: 'acme/demo#3',
    number: 3,
    reviewed: null,
    reviewBase: null,
    task: undefined,
    metrics: [],
    seen: [],
  }
  await processSnapshot(fresh, await snapshot(fresh), c, () => {})
  assert.equal(fresh.publishing, undefined)
  assert.equal(fresh.status, 'waiting-for-ci')
  assert.equal(read(home + '/pr.json').reviews.totalCount, 1)
  assert.equal(
    fs
      .readFileSync(home + '/sent', 'utf8')
      .trim()
      .split('\n').length,
    2,
  )
  fs.unlinkSync(home + '/lost-response')
  save(home + '/before-post', '1')
  save(home + '/pr.json', data)
  fresh.reviewed = null
  const checkpoint = () => save(home + '/checkpoint.json', fresh)
  await assert.rejects(processSnapshot(fresh, await snapshot(fresh), c, checkpoint), /GitHub review write failed/)
  const restored = read(home + '/checkpoint.json')
  assert.equal(restored.reviewDraft.delivery.unsent, true)
  assert.equal(restored.reviewDraft.delivery.creates, 1)
  assert.ok(restored.reviewDraft.body.comments.length)
  fs.unlinkSync(home + '/before-post')
  const { sendDraft } = await import('../review-publication.js')
  const obsolete = (delivery) => {
    const copy = structuredClone(restored)
    copy.reviewDraft.body.comments[0].line = 3
    copy.reviewDraft.delivery = delivery
    return copy
  }
  const known = obsolete({ creates: 0, id: '42' })
  await sendDraft(known, c, () => {})
  assert.equal(known.reviewDraft.delivery.checks, 1)
  assert.equal(read(home + '/pr.json').reviews.totalCount, 0)
  const job = jobFile(restored.key)
  persist(restored)
  save(home + '/before-submit', '1')
  try {
    await tickOne(restored.key, true)
    const staged = read(job)
    assert.equal(staged.pollRetry, true)
    assert.equal(staged.reviewDraft.delivery.id, '42')
    const draft = read(home + '/pr.json')
    assert.equal(draft.reviews.nodes[0].state, 'PENDING')
    fs.unlinkSync(home + '/before-submit')

    // A verified, stale draft is a human decision, even on an older watcher blocked on a read.
    const changedDraft = { ...draft, title: 'Updated after draft creation' }
    save(home + '/pr.json', changedDraft)
    save(job, { ...staged, block: 'Incomplete pagination for reviews', blockKind: 'error' })
    await tickOne(staged.key, true)
    const held = read(job)
    assert.equal(held.blockKind, 'decision')
    assert.equal(held.pollFailure, undefined)
    assert.match(held.block, /Inspect the draft/)
    assert.equal(held.snapshot.title, changedDraft.title)
    assert.equal(held.reviewDraft.delivery.id, '42')
    assert.deepEqual(read(home + '/pr.json'), changedDraft)
    save(job, staged)
    save(home + '/pr.json', draft)

    // Pending server drafts must be verified, even if a stale local line is invalid.
    for (const creates of [0, 1]) {
      const uncertain = obsolete({ creates, quickRetries: 2 })
      await sendDraft(uncertain, c, () => {})
      assert.equal(uncertain.reviewDraft.delivery.id, '42')
      assert.equal(uncertain.reviewDraft.delivery.commentChecks, 1)
      assert.deepEqual(read(home + '/pr.json'), draft)
    }
    const reports = () => files(state + '/diagnostics').map((file) => read(file))
      .filter((entry) => entry.operation === 'verify draft comments')
    save(home + '/lag', '1')
    const sent = fs.readFileSync(home + '/sent', 'utf8')
    await tickOne(staged.key, true)
    assert.equal(read(job).pollRetry, undefined)
    assert.equal(read(job).reviewDraft, undefined)
    assert.equal(read(home + '/pr.json').reviews.nodes[0].state, 'COMMENTED')
    assert.ok(reports().some((r) => r.kind === 'missing comments' && r.recovered && r.attempts === 2))
    fs.writeFileSync(home + '/sent', sent)
    save(job, staged)

    const edited = structuredClone(draft)
    edited.reviews.nodes[0].comments[0].body = 'Edited after staging'
    save(home + '/pr.json', edited)
    for (let count = 1; count <= 2; count++) {
      await tickOne(staged.key, true)
      const recovering = read(job)
      assert.equal(recovering.pollRetry, true)
      assert.ok(!recovering.block)
      assert.equal(recovering.reviewDraft.delivery.commentChecks, count)
      assert.deepEqual(read(home + '/pr.json'), edited)
    }
    await tickOne(staged.key, true)
    assert.match(read(job).block, /still differs .*body mismatch/)
    assert.ok(reports().some((r) => r.kind === 'body mismatch' && !r.recovered && r.attempts === 5))
    assert.doesNotMatch(JSON.stringify(reports()), /Edited after staging|one\.js|Missing guard/)
    assert.equal(read(job).pollRetry, undefined)
    assert.deepEqual(read(home + '/pr.json'), edited)

    const partial = structuredClone(draft)
    partial.reviews.nodes[0].comments.pop()
    save(home + '/pr.json', partial)
    save(job, { ...staged, last: 0 })
    await tickOne(restored.key)
    assert.equal(read(job).pollRetry, true)
    assert.deepEqual(read(home + '/pr.json'), partial)
    save(home + '/pr.json', draft)
    await tickOne(restored.key, true)
    assert.equal(read(job).reviewDraft, undefined)
    assert.equal(read(home + '/pr.json').reviews.totalCount, 1)
    assert.equal(read(home + '/pr.json').reviews.nodes[0].state, 'COMMENTED')
  } finally {
    fs.unlinkSync(job)
  }
  // A reconciled, rejected draft predating rename detection must go back to triage.
  const rejected = obsolete({ creates: 0 })
  save(home + '/pr.json', data)
  await processSnapshot(rejected, await snapshot(rejected), c, () => {})
  assert.equal(rejected.reviewDraft, undefined)
  assert.equal(read(home + '/pr.json').reviews.totalCount, 0)
  const valid = structuredClone(restored)
  valid.reviewDraft.delivery = { creates: 0 }
  await processSnapshot(valid, await snapshot(valid), c, () => {})
  assert.equal(read(home + '/pr.json').reviews.nodes[0].state, 'COMMENTED')
  const changed = structuredClone(restored)
  save(home + '/pr.json', { ...data, baseRefOid: 'different' })
  await processSnapshot(changed, await snapshot(changed), c, () => {})
  assert.equal(changed.reviewDraft, undefined)
  assert.equal(read(home + '/pr.json').reviews.totalCount, 0)
  // A new relevant thread invalidates triage, not the underlying review.
  const interrupted = structuredClone(restored)
  const bot = { id: 'new', author: { login: 'bot', __typename: 'Bot' }, body: 'Check the guard' }
  save(home + '/pr.json', {
    ...data,
    reviewThreads: group([
      { id: 'late', path: 'one.js', line: 1, isResolved: false, comments: group([bot]) },
    ]),
  })
  const retry = async () => processSnapshot(interrupted, await snapshot(interrupted), c, () => {})
  const before = interrupted.metrics.length
  await retry()
  assert.equal(interrupted.reviewDraft, undefined)
  assert.equal(interrupted.reviewRuns.at(-1).deferred, 'publication-context')
  await retry()
  assert.equal(interrupted.reviewRuns.at(-1).reason, 'reuse')
  assert.deepEqual(
    interrupted.metrics.slice(before).map((m) => m.name),
    ['triage'],
  )
  assert.equal(read(home + '/pr.json').reviews.totalCount, 1)
  // Ordinary bot summaries do not prevent publication of a verified draft.
  save(home + '/pr.json', { ...data, comments: group([bot]) })
  const runs = restored.metrics.length
  const expected = restored.reviewDraft.body
  await processSnapshot(restored, await snapshot(restored), c, () => {})
  await processSnapshot(restored, await snapshot(restored), c, () => {})
  assert.equal(restored.reviewDraft, undefined)
  assert.equal(restored.metrics.length, runs)
  assert.equal(read(home + '/pr.json').reviews.totalCount, 1)
  assert.deepEqual(
    JSON.parse(
      fs
        .readFileSync(home + '/sent', 'utf8')
        .trim()
        .split('\n')
        .at(-1),
    ),
    expected,
  )

  const { revisionId } = await import('../review-publication.js')
  // Targeted validation requires a follow-up that edits the file without renaming it.
  save(root + '/one.js', 'input?.foo()\n' + tail)
  await git(root, 'commit', '-am', 'guard input')
  const fixed = await git(root, 'rev-parse', 'HEAD')
  const prior = payload(
    { head },
    [],
    ['engineering'],
    1,
    revisionId({ head, base }),
    false,
  )
  save(home + '/pr.json', {
    ...data,
    headRefOid: fixed,
    reviews: group([{ body: prior.body, author: { login: 'me' }, state: 'COMMENTED' }]),
  })
  const targeted = {
    ...p,
    key: 'acme/demo#42',
    reviewed: head,
    reviewBase: base,
    reviewRound: 1,
    task: undefined,
    metrics: [],
    seen: [],
    reviewRuns: [],
    validationFix: {
      previous: head,
      head: fixed,
      base,
      issues: [{ file: 'one.js', issue: 'guard input' }],
    },
  }
  c.routing.strategy = 'thorough'
  c.review.reviewers = { engineering: 'always', 'second-opinion': 'adaptive' }
  await processSnapshot(targeted, await snapshot(targeted), c, () => {})
  assert.deepEqual(
    targeted.metrics.map((m) => m.name),
    ['engineering', 'triage'],
  )
  assert.match(read(home + '/pr.json').reviews.nodes.at(-1).body, /Targeted fix validation/)
  assert.equal(targeted.validationFix, undefined)
})

test('confirmed push closes staged threads before CI or another review, leaving new feedback open', async () => {
  const root = home + '/repo'
  const author = { login: 'bot', __typename: 'Bot' }
  const thread = (id) => ({
    id,
    isResolved: false,
    comments: group([{ id, author, updatedAt: 'now', body: 'check' }]),
  })
  const pr = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([thread('first'), thread('second'), thread('already-resolved')]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
  }
  save(home + '/pr.json', pr)
  const p = {
    root,
    repo: 'acme/demo',
    key: 'acme/demo#2',
    number: 2,
    branch: 'topic',
    seen: [],
    requests: [],
    rounds: 4,
    limit: 4,
    reviewed: 'old',
  }
  const s = await snapshot(p)
  p.pending = {
    head: 'new',
    base: 'base',
    requests: [],
    messages: s.events.map((event) => ({ event, body: 'Fixed in new' })),
  }
  const resolved = pr.reviewThreads.nodes[2]
  resolved.isResolved = true
  resolved.comments.nodes[0].body = 'Addressed in new'
  resolved.comments.nodes[0].updatedAt = 'later'
  pr.reviewThreads.nodes.push(thread('third'))
  pr.reviewThreads.totalCount++
  const comments = pr.reviewThreads.nodes[1].comments
  comments.nodes.push({ id: 'extra', author, body: 'another question', updatedAt: 'later' })
  comments.totalCount++
  save(home + '/pr.json', pr)
  const tick = async () => processSnapshot(p, await snapshot(p), config(), () => {})
  p.pending.previousHead = 'old'
  p.pending.pushedAt = Date.now()
  await processSnapshot(p, { ...s, head: 'old' }, config(), () => {})
  assert.equal(p.status, 'verifying')
  assert.ok(p.pending)
  p.pending.pushedAt -= 61000
  await assert.rejects(
    processSnapshot(p, { ...s, head: 'old' }, config(), () => {}),
    /unexpected PR head/,
  )
  p.pending.head = 'wrong'
  await assert.rejects(tick(), /Revision changed/)
  assert.equal(read(home + '/pr.json').reviewThreads.nodes[0].comments.totalCount, 1)
  p.pending.head = 'new'
  await tick()
  const threads = read(home + '/pr.json').reviewThreads.nodes
  assert.deepEqual(
    threads.map((t) => [t.isResolved, t.comments.totalCount]),
    [
      [true, 2],
      [false, 3],
      [true, 1],
      [false, 1],
    ],
  )
  assert.match(threads[0].comments.nodes[1].body, /Fixed in new/)
  assert.equal(p.pending, undefined)
  assert.equal(p.status, 'refreshing')
  assert.equal(p.reviewed, 'old')
})

test('review thresholds follow published rounds independently of corrections', () => {
  const c = config()
  for (const [round, count] of [
    [1, 5],
    [2, 5],
    [3, 3],
    [4, 3],
    [5, 2],
    [20, 2],
  ]) {
    const s = { flowReviews: Array(round - 1) }
    const policy = reviewPolicy({ rounds: 55 }, s, c)
    assert.equal(policy.round, round)
    assert.deepEqual(policy.levels, ['critical', 'high', 'medium', 'low', 'nit'].slice(0, count))
    const recap = payload({ head: 'abc' }, [], [], round, 'id', true, policy.levels)
    assert.equal(recap.body.includes('⚪'), round <= 2)
    assert.equal(recap.body.includes('🟡'), round <= 4)
  }
  c.review.publish = false
  assert.deepEqual(reviewPolicy({ privateReviewRounds: 4 }, {}, c).levels, ['critical', 'high'])
  c.review.minimum_severity_by_round = ['nit']
  assert.equal(reviewPolicy({ privateReviewRounds: 12 }, {}, c).levels.length, 5)
})

test('two oversized file batches publish a single recap and retain reviewer attribution', async () => {
  const root = home + '/repo'
  const base = await git(root, 'rev-parse', 'HEAD')
  for (const name of ['one.js', 'two.js']) save(root + '/' + name, 'input.foo()\n'.repeat(30))
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'two files')
  const head = await git(root, 'rev-parse', 'HEAD')
  const data = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    headRefName: 'topic',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
  }
  save(home + '/pr.json', data)
  fs.rmSync(home + '/disconnect', { force: true })
  save(home + '/sent', '')
  const p = {
    root,
    repo: 'acme/demo',
    key: 'acme/demo#3',
    number: 3,
    branch: 'topic',
    metrics: [],
    seen: [],
    findings: [],
    decisions: [],
    requests: [],
  }
  const c = config()
  c.review.max_chars = 650
  c.review.reviewers = { engineering: 'always' }
  const { publishReview } = await import('../review-publication.js')
  const report = {
    plan: [{ name: 'engineering' }],
    metrics: [{ name: 'engineering', candidateIds: ['1111111111111111', '2222222222222222'] }],
    findings: ['one.js', 'two.js'].map((file, i) => ({
      ...candidate,
      file,
      line: 4,
      id: String(i + 1).repeat(16),
    })),
  }
  await publishReview(p, await snapshot(p), c, report, false, () => {})
  const sent = JSON.parse(fs.readFileSync(home + '/sent', 'utf8'))
  assert.equal(p.metrics.length, 2)
  assert.equal(sent.comments.length, 2)
  assert.match(sent.body, /2 new inline threads/)
  assert.equal(report.metrics[0].publishedIds.length, 2)
})

test('deletion-only review uses original lines, including a fully removed file', async () => {
  const { triageBatches } = await import('../review-publication.js')
  const diff = [
    'diff --git a/one.js b/one.js',
    '--- a/one.js',
    '+++ b/one.js',
    '@@ -9,7 +9,6 @@',
    ' a',
    ' b',
    ' c',
    '-old',
    ' d',
    ' e',
    ' f',
    '@@ -55,16 +54,13 @@',
    ' a',
    ' b',
    ' c',
    '-comment',
    ' d',
    ' e',
    ' f',
    ' g',
    ' h',
    ' i',
    ' j',
    '-comment',
    '-old',
    ' k',
    ' l',
    ' m',
  ].join('\n')
  for (const patch of [diff, diff.replace('+++ b/one.js', '+++ /dev/null')]) {
    const [batch] = triageBatches(patch, [candidate], 120000)
    assert.deepEqual([...batch.removed.get('one.js')], [12, 58, 66, 67])
    const verify = (side) =>
      verified(
        [candidate],
        { decisions: [{ ...decision, line: 58, side }] },
        batch.lines,
        batch.removed,
      )
    assert.throws(() => verify('RIGHT'), /anchor/)
    const body = payload({ head: 'abc' }, verify('LEFT'), ['engineering'], 1, 'rev', false)
    assert.equal(body.comments[0].side, 'LEFT')
    assert.equal(body.comments[0].line, 58)
  }
})

test('auto mode uses a guarded queue entry and never falls back on a queue failure', async () => {
  const p = {
    root: home,
    repo: 'acme/demo',
    number: 42,
    mode: 'auto-merge',
    trunk: 'main',
    reviewed: 'new',
    reviewBase: 'base',
    requests: [],
    seen: [],
  }
  const pr = {
    id: 'PR42',
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    mergeStateStatus: 'CLEAN',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    queue: { id: 'q' },
  }
  const run = async () => {
    save(home + '/pr.json', pr)
    return advance(p, await snapshot(p))
  }
  assert.equal(await run(), 'in-merge-queue')
  pr.rejectQueue = true
  await assert.rejects(run(), /gh failed/)
  delete pr.queue
  await assert.rejects(run(), /determine merge queue/)
  assert.equal(fs.existsSync(home + '/merge'), false)
  pr.queue = null
  assert.equal(await run(), 'merge-requested')
  assert.ok(read(home + '/merge').includes('--match-head-commit'))
})

test('moving main preserves replies only for disjoint changes', async () => {
  const root = home + '/moving'
  fs.mkdirSync(root)
  const run = (...args) => git(root, ...args)
  await run('init', '-b', 'main')
  await run('config', 'user.email', 'test@example.org')
  await run('config', 'user.name', 'test')
  await run('config', 'commit.gpgsign', 'false')
  await run('commit', '--allow-empty', '-m', 'base')
  await run('remote', 'add', 'origin', root)
  const base = await run('rev-parse', 'HEAD')
  async function change(file, value) {
    save(root + '/' + file, value)
    await run('add', file)
    await run('commit', '-m', value)
    return run('rev-parse', 'HEAD')
  }
  await run('switch', '-c', 'topic')
  const head = await change('code', 'feature')
  await run('switch', 'main')
  for (const file of ['notes', 'code']) {
    const baseRefOid = await change(file, 'trunk-' + file)
    const pr = {
      state: 'OPEN',
      author: { login: 'me' },
      headRefOid: head,
      baseRefOid,
      headRefName: 'topic',
      baseRefName: 'main',
      reviews: group([]),
      comments: group([]),
      reviewThreads: group([
        {
          id: 't',
          isResolved: false,
          comments: group([
            {
              id: 'x',
              body: 'check',
              updatedAt: 'now',
              author: { login: 'bot', __typename: 'Bot' },
            },
          ]),
        },
      ]),
      commits: { nodes: [] },
    }
    save(home + '/pr.json', pr)
    const p = {
      root,
      repo: 'acme/demo',
      key: 'acme/demo#42',
      number: 42,
      branch: 'topic',
      requests: [],
      seen: [],
    }
    const s = await snapshot(p)
    p.pending = {
      head,
      base,
      baseBranch: 'main',
      requests: [],
      messages: [{ event: s.events[0], body: 'fixed' }],
    }
    await processSnapshot(p, s, config(), () => {})
    assert.equal(p.status, 'refreshing')
    assert.equal(p.pending, undefined)
    assert.equal(read(home + '/pr.json').reviewThreads.nodes[0].isResolved, file === 'notes')
    assert.equal(p.seen.length, file === 'notes' ? 1 : 0)
  }
})

test('pagination reads three pages in order and rejects inconsistent discussions', async () => {
  const p = { root: home, repo: 'acme/demo', number: 42 }
  const peer = { login: 'peer', __typename: 'User' }
  const comment = (id) => ({ id, author: peer, body: id, updatedAt: 'now' })
  const review = (index, state = 'COMMENTED') => ({ ...comment('r' + index), state })
  const page = (totalCount, nodes, startCursor) => ({
    totalCount,
    nodes,
    pageInfo: { hasPreviousPage: Boolean(startCursor), startCursor },
  })
  const reviewPage = (nodes, endCursor) => ({
    totalCount: 201, nodes, pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
  })
  const older = (id, field, page) => ({ id, field, page })
  const reviews = Array.from({ length: 201 }, (_, index) => review(index))
  reviews[0].state = 'CHANGES_REQUESTED'
  reviews[199].state = 'APPROVED'
  reviews[200] = { ...reviews[200], author: { login: 'me' }, state: 'PENDING', fullDatabaseId: 42 }
  const thread = { id: 'old', comments: page(2, [comment('reply')], 'history') }
  const pr = {
    id: 'pr',
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    commits: { nodes: [] },
    comments: page(2, [comment('new comment')], 'comments'),
    reviews: reviewPage(reviews.slice(0, 100), 'first'),
    reviewThreads: page(2, [{ id: 'latest', isResolved: true, comments: group([]) }], 'threads'),
    pages: {
      comments: older('pr', 'comments', page(2, [comment('old comment')])),
      first: older('pr', 'reviews', reviewPage(reviews.slice(100, 200), 'second')),
      second: older('pr', 'reviews', reviewPage(reviews.slice(200))),
      threads: older('pr', 'reviewThreads', page(2, [thread])),
      history: older('old', 'comments', page(2, [comment('root')])),
    },
  }
  save(home + '/pr.json', pr)
  const s = await snapshot(p)
  assert.deepEqual(s.events.map((event) => event.body), [
    'old comment',
    'new comment',
    ...reviews.slice(0, -1).map((item) => item.body),
    'root',
    'reply',
  ])
  assert.deepEqual(s.approvals, ['peer'])
  assert.deepEqual(s.manualThreads, ['old'])

  assert.equal(s.pendingReviews[0].id, 42)
  pr.pages.second.page.nodes = []
  save(home + '/pr.json', pr)
  await assert.rejects(snapshot(p), /Incomplete pagination page/)
  pr.pages.second.page.nodes = reviews.slice(200)
  pr.pages.second.head = 'moved'
  save(home + '/pr.json', pr)
  const { pollOperation } = await import('../recovery.js')
  await assert.rejects(snapshot(p), (error) => {
    assert.match(error.message, /changed during pagination/)
    return pollOperation(error) === 'GraphQL PR pagination'
  })
  const replacement = structuredClone(pr)
  replacement.headRefOid = 'moved'
  replacement.comments.nodes = [comment('fresh comment')]
  pr.pages.second.replacement = replacement
  save(home + '/pr.json', pr)
  const observed = []
  const fresh = await snapshot(p, undefined, (result) => observed.push(result))
  assert.equal(fresh.head, 'moved')
  assert.equal(fresh.events[1].body, 'fresh comment')
  assert.deepEqual(observed, [fresh])

  pr.pages.second.viewer = { login: 'other' }
  save(home + '/pr.json', pr)
  await assert.rejects(snapshot(p), /unauthorized pagination/)
  let calls = 0
  await assert.rejects(snapshot(p, () => {
    calls++
    throw Error('PR changed during pagination')
  }), /changed during pagination/)
  assert.equal(calls, 1)
  delete pr.pages.second.viewer
  delete pr.pages.second.head
  pr.pages.second.page.totalCount++
  pr.pages.second.replacement = { ...replacement, state: 'CLOSED' }
  save(home + '/pr.json', pr)
  assert.equal((await snapshot(p)).closed, 'CLOSED')
  pr.pages.second.page.totalCount--
  delete pr.pages.second.replacement
  pr.pages.first.page.pageInfo.endCursor = 'first'
  save(home + '/pr.json', pr)
  await assert.rejects(snapshot(p), /Invalid pagination cursor/)
  pr.pages.first.page.pageInfo.endCursor = 'second'
  pr.pages.second.page.nodes[0] = reviews[1]
  save(home + '/pr.json', pr)
  await assert.rejects(snapshot(p), /Duplicate pagination result/)
})

test('a lost thread resolution response can be confirmed without paging unrelated reviews', async () => {
  const p = { root: home, repo: 'acme/demo', key: 'acme/demo#42', number: 42 }
  const pr = {
    state: 'OPEN',
    author: { login: 'me' },
    comments: group([]),
    reviews: { ...group([]), totalCount: 101, pageInfo: { hasNextPage: true } },
    reviewThreads: group([{ id: 'resolved', isResolved: false, comments: group([]) }]),
    loseResolveResponse: true,
  }
  save(home + '/pr.json', pr)
  await assert.rejects(snapshot(p), /Invalid pagination cursor/)
  await resolve(p, 'resolved')
  assert.equal(read(home + '/pr.json').reviewThreads.nodes[0].isResolved, true)
})

test('a base failure holds follow-up until the head or base changes or CI stops failing', async () => {
  const author = { login: 'me' }
  const review = (base, head = 'new') => ({
    author,
    state: 'COMMENTED',
    body: '🤖 PR Flow · <!-- pr-flow-review:' + hash(head + ':' + base) + ' -->',
  })
  const pr = (base, state, head = 'new', failedCommits = [head]) => ({
    state: 'OPEN',
    author,
    failedCommits,
    headRefOid: head,
    baseRefOid: base,
    headRefName: 'topic',
    baseRefName: 'main',
    comments: group([]),
    reviews: group([review('base'), review('base2'), review('base', 'newer')]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] },
  })
  const p = {
    root: home, repo: 'acme/demo', key: 'acme/demo#43', number: 43, mode: 'draft',
    seen: [], requests: [], findings: [], reviewed: 'new', reviewBase: 'base',
    status: 'needs-attention', blockKind: 'decision',
    block: 'Base also fails. Inspect and consider a separate PR.',
  }
  const file = jobFile(p.key)
  const poll = async (data, delta) => {
    save(home + '/pr.json', data)
    persist({ ...p, ...delta })
    await tickOne(p.key, true)
    return read(file)
  }
  try {
    assert.equal((await poll(pr('base', 'FAILURE'))).block, p.block)
    assert.equal((await poll(pr('base', 'SUCCESS'), { paused: true })).block, p.block)
    const green = await poll(pr('base', 'SUCCESS'))
    assert.equal(green.block, null)
    assert.equal(green.status, 'ready-for-you')
    const moved = await poll(pr('base2', 'PENDING'))
    assert.equal(moved.block, null)
    assert.equal(moved.status, 'waiting-for-ci')
    for (const data of [pr('base2', 'FAILURE'), pr('base', 'FAILURE', 'newer')]) {
      const resumed = await poll(data)
      assert.equal(resumed.block, null)
      assert.equal(resumed.status, 'waiting-for-origin')
    }
    // Only the new base commit has a failed run, so this hold proves it was looked up.
    const held = await poll(pr('base2', 'FAILURE', 'new', ['new', 'base2']))
    assert.equal(held.block, baseWaitReason)
    assert.equal(held.blockKind, 'base')
    assert.equal(held.status, 'needs-attention')
    const stacked = await poll(pr('base2', 'FAILURE'), { parent: 'acme/demo#1', snapshot: { base: 'base' } })
    assert.match(stacked.block, /Review rebase or restack/)
  } finally {
    fs.rmSync(file, { force: true })
  }
})

test('the watcher retries exhausted reads on later polls and clears only a proven review block', async () => {
  const p = {
    root: home,
    repo: 'acme/demo',
    key: 'acme/demo#42',
    number: 42,
    mode: 'draft',
    status: 'queued',
    seen: [],
    requests: [],
    findings: [],
    block: null,
  }
  const revision = hash('new:base')
  const id = 'a'.repeat(16)
  const author = { login: 'me' }
  const pr = {
    state: 'OPEN',
    author,
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    comments: group([]),
    reviews: group([{ author, state: 'COMMENTED', body: '🤖 PR Flow · <!-- pr-flow-review:' + revision + ' -->' }]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    readOffline: true,
  }
  const file = jobFile(p.key)
  save(home + '/pr.json', pr)
  persist(p)
  try {
    await tickOne(p.key)
    const waiting = read(file)
    assert.equal(waiting.pollRetry, true)
    assert.equal(waiting.retryOperation, 'GraphQL PR snapshot')
    await tickOne(p.key, true)
    const repeated = read(file)
    assert.equal(repeated.pollFailure.delay, waiting.pollFailure.delay * 2)
    save(file, { ...repeated, last: Date.now() - waiting.pollFailure.delay })
    assert.equal(waiting.block, null)
    assert.equal(waiting.status, 'queued')

    delete pr.readOffline
    save(home + '/pr.json', pr)
    await tickOne(p.key)
    assert.equal(read(file).synced, undefined)
    save(file, { ...waiting, last: 0 })
    await tickOne(p.key)
    const recovered = read(file)
    assert.equal(recovered.pollRetry, undefined)
    assert.equal(recovered.retryOperation, undefined)
    assert.equal(recovered.pollFailure, undefined)
    assert.equal(recovered.status, 'ready-for-you')

    save(home + '/pr.json', { ...pr, readDenied: true })
    await tickOne(p.key, true)
    await tickOne(p.key, true)
    const denied = read(file)
    assert.equal(denied.status, 'needs-attention')
    assert.equal(denied.pollFailure.delay, repeated.pollFailure.delay)
    save(file, { ...denied, pollFailure: { ...denied.pollFailure, delay: 200000 } })
    await tickOne(p.key, true)
    assert.equal(read(file).pollFailure.delay, 300000)
    const settings = home + '/config/config.yaml'
    save(settings, { watcher: { interval: 420 } })
    try {
      await tickOne(p.key, true)
      assert.equal(read(file).pollFailure.delay, 420000)
    } finally {
      fs.rmSync(settings)
    }
    save(home + '/pr.json', pr)
    save(file, { ...denied, last: Date.now() - waiting.pollFailure.delay })
    await tickOne(p.key)
    assert.deepEqual(read(file).pollFailure, denied.pollFailure)
    save(file, { ...denied, last: Date.now() - denied.pollFailure.delay - 1, synced: 0 })
    await tickOne(p.key)
    const resumed = read(file)
    assert.ok(resumed.synced > 0)
    assert.equal(resumed.pollFailure, undefined)

    const reason = 'Review publication uncertain. Check GitHub before reconcile --approve.'
    const blocked = {
      ...recovered,
      block: reason,
      blockKind: 'error',
      status: 'needs-attention',
      publishing: { revision, ids: [id] },
    }
    save(file, { ...blocked, last: 0 })
    await tickOne(p.key)
    assert.equal(read(file).block, reason)
    assert.deepEqual(read(file).publishing, blocked.publishing)

    const body = '🤖 PR Flow · <!-- pr-flow-finding:' + id + ' -->'
    pr.reviewThreads = group([{ id: 'thread', isResolved: true, comments: group([{ author, body }]) }])
    save(home + '/pr.json', pr)
    save(file, { ...blocked, last: 0 })
    await tickOne(p.key)
    assert.equal(read(file).block, null)
    assert.equal(read(file).publishing, undefined)
    assert.equal(read(file).status, 'ready-for-you')
  } finally {
    fs.unlinkSync(file)
  }
})

test('polling recovers a confirmed reply and retries a dropped resolution without reposting', async () => {
  const p = {
    root: home,
    repo: 'acme/demo',
    key: 'acme/demo#42',
    number: 42,
    branch: 'topic',
    status: 'verifying',
    seen: [],
    requests: [],
  }
  const bot = { login: 'automation', __typename: 'Bot' }
  const pr = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([{
      id: 'thread',
      isResolved: false,
      comments: group([{ id: 'root', author: bot, updatedAt: 'now', body: 'Check this' }]),
    }]),
    commits: { nodes: [] },
    loseReplyResponse: true,
    loseResolveRequest: true,
  }
  const remote = home + '/pr.json'
  const file = jobFile(p.key)
  save(remote, pr)
  const s = await snapshot(p)
  p.pending = {
    head: s.head,
    base: s.base,
    branch: s.branch,
    baseBranch: s.baseBranch,
    requests: [],
    messages: [{ event: s.events[0], body: 'Addressed' }],
  }
  persist(p)
  try {
    await tickOne(p.key, true)
    assert.equal(read(file).replyInProgress, s.events[0].id)
    assert.ok(!read(file).block)
    assert.equal(read(file).pollRetry, true)
    assert.equal(read(file).replyChecks, 0)

    await tickOne(p.key, true)
    assert.equal(read(file).replyInProgress, undefined)
    assert.equal(read(file).pollRetry, true)
    assert.equal(read(file).block, null)
    assert.equal(read(remote).reviewThreads.nodes[0].isResolved, false)

    await tickOne(p.key, true)
    assert.equal(read(file).pollRetry, undefined)
    assert.equal(read(file).pending, undefined)
    const [thread] = read(remote).reviewThreads.nodes
    assert.equal(thread.isResolved, true)
    assert.equal(thread.comments.nodes.length, 2)
  } finally {
    fs.unlinkSync(file)
  }
})

test('human participation reserves the whole thread even after a bot reply was staged', async () => {
  const p = {
    root: home,
    repo: 'acme/demo',
    key: 'acme/demo#42',
    number: 42,
    branch: 'topic',
    seen: [],
    requests: [],
    reviewed: 'new',
    reviewBase: 'base',
    findings: [],
  }
  const bot = { login: 'automation', __typename: 'Bot' }
  const peer = { login: 'reviewer', __typename: 'User' }
  const comment = (id, author) => ({ id, author, body: 'feedback ' + id, updatedAt: 'now' })
  const thread = { id: 'mixed', isResolved: false, comments: group([comment('a', bot)]) }
  const pr = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    reviews: group([{ ...comment('approve', peer), state: 'APPROVED', body: '' }]),
    comments: group([]),
    reviewThreads: group([thread]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  }
  save(home + '/pr.json', pr)
  const first = await snapshot(p)
  p.pending = {
    head: 'new',
    base: 'base',
    requests: [],
    messages: [{ event: first.events[0], body: 'staged' }],
  }
  thread.comments = group([comment('a', bot), comment('b', peer)])
  pr.reviewThreads = group([
    thread,
    { id: 'bot', isResolved: false, comments: group([comment('c', bot)]) },
  ])
  save(home + '/pr.json', pr)
  const current = await snapshot(p)
  assert.deepEqual(current.approvals, ['reviewer'])
  assert.deepEqual(current.manualThreads, ['mixed'])
  assert.equal(current.reviewContext.length, 1)
  await processSnapshot(p, current, config(), () => {})
  assert.deepEqual(read(home + '/pr.json').reviewThreads.nodes[0], thread)
  await processSnapshot(p, current, config(), () => {})
  assert.deepEqual(
    p.task.events.map((e) => e.thread),
    ['bot'],
  )
})

async function interruptedReplies(delivered) {
  const author = { login: 'automation', __typename: 'Bot' }
  const pr = {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    commits: { nodes: [] },
    comments: group([]),
    reviews: group([]),
    reviewThreads: group(
      ['first', 'uncertain', 'last'].map((id) => ({
        id,
        isResolved: false,
        comments: group([{ id, author, body: id, updatedAt: 'now' }]),
      })),
    ),
  }
  save(home + '/pr.json', pr)
  const p = {
    root: home,
    repo: 'acme/demo',
    key: 'acme/demo#42',
    number: 42,
    branch: 'topic',
    requests: [],
    session: 'original',
    seen: [],
    status: 'needs-attention',
    block: 'Connection reset by peer',
    blockKind: 'error',
  }
  const s = await snapshot(p)
  const messages = s.events.map((event) => ({ event, body: 'Fixed ' + event.body }))
  p.pending = {
    head: s.head,
    base: s.base,
    branch: s.branch,
    baseBranch: s.baseBranch,
    messages,
    requests: [],
  }
  p.seen.push(messages[0].event.id)
  p.replyInProgress = messages[1].event.id
  for (const { event, body } of messages.slice(0, delivered ? 2 : 1)) await reply(p, event, body)
  return p
}

test('missing reply stays in verification before escalating without a second write', async () => {
  const p = await interruptedReplies(false)
  const file = jobFile(p.key)
  const before = read(home + '/pr.json')
  persist({ ...p, block: null, status: 'verifying', pollRetry: true, replyChecks: 0 })
  try {
    await tickOne(p.key, true)
    assert.equal(read(file).pollRetry, true)
    assert.equal(read(file).block, null)
    assert.equal(read(file).replyChecks, 1)
    await tickOne(p.key, true)
    assert.match(read(file).block, /Reply unconfirmed/)
    assert.equal(read(file).pollRetry, undefined)
    assert.equal(read(file).replyInProgress, p.replyInProgress)
    assert.deepEqual(read(home + '/pr.json'), before)
  } finally {
    fs.unlinkSync(file)
  }
})

test('approved CLI reconciliation preserves the batch and the watcher replies exactly once', async (t) => {
  const settings = home + '/config/config.yaml'
  save(settings, { watcher: { auto_start: false } })
  t.after(() => fs.rmSync(settings))
  for (const delivered of [false, true]) {
    const p = await interruptedReplies(delivered)
    const file = jobFile(p.key)
    persist(p)
    const before = read(home + '/pr.json')
    const reconcile = (session, ...flags) =>
      execFileSync(process.execPath, ['cli.js', 'reconcile', p.key, ...flags], {
        cwd: new URL('../', import.meta.url),
        env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: session },
        stdio: 'pipe',
      })
    const blocked = read(file)
    assert.throws(() => reconcile('original'), /approve/)
    assert.throws(() => reconcile('other', '--approve'), /session/)
    assert.deepEqual(read(file), blocked)
    reconcile('original', '--approve')
    assert.deepEqual(read(home + '/pr.json'), before)
    const resumed = read(file)
    assert.equal(resumed.block, null)
    assert.equal(resumed.replyInProgress, undefined)
    assert.equal(resumed.seen.length, delivered ? 2 : 1)
    assert.deepEqual(resumed.pending, blocked.pending)
    assert.throws(() => reconcile('original', '--approve'), /already in progress/)
    assert.deepEqual(read(file), resumed)
    await tickOne(p.key, true)
    assert.equal(read(file).pending, undefined)
    const threads = read(home + '/pr.json').reviewThreads.nodes
    for (const thread of threads) {
      assert.equal(thread.isResolved, true)
      assert.equal(thread.comments.totalCount, 2)
      assert.match(thread.comments.nodes[1].body, /pr-flow-response:/)
    }
    fs.unlinkSync(file)
  }
})

test('thread reconciliation rejects changed revisions, feedback and ambiguous deliveries atomically', async () => {
  const p = await interruptedReplies(true)
  const original = structuredClone(p)
  const before = read(home + '/pr.json')
  for (const change of [
    (pr) => (pr.state = 'CLOSED'),
    (pr) => (pr.headRefOid = 'other'),
    (pr) => (pr.baseRefOid = 'other'),
    (pr) => (pr.headRefName = 'other'),
    (pr) => (pr.baseRefName = 'other'),
    (pr) => (pr.mergeQueueEntry = { position: 1 }),
    (pr) => (pr.autoMergeRequest = {}),
    (pr) => (pr.reviews = group([{ author: { login: 'me' }, state: 'PENDING' }])),
    (pr) => (pr.reviewThreads.nodes[2].comments.nodes[0].body = 'edited'),
    (pr) => {
      const first = pr.reviewThreads.nodes[0]
      first.comments = group([first.comments.nodes[0]])
    },
    (pr) => (pr.reviewThreads.nodes[1].comments.nodes[1].author = { login: 'other' }),
    (pr) => (pr.reviewThreads.nodes[1].comments.nodes[1].body = 'different'),
    (pr) => (pr.reviewThreads.nodes[1].comments.nodes[1].pullRequestReview = { state: 'PENDING' }),
    (pr) => {
      const t = pr.reviewThreads.nodes[1]
      t.comments = group([...t.comments.nodes, t.comments.nodes[1]])
    },
    (pr) => (pr.reviewThreads = group(pr.reviewThreads.nodes.slice(0, 2))),
    (pr) => (pr.reviewThreads = group([...pr.reviewThreads.nodes, { id: 'new', isResolved: false }])),
  ]) {
    const changed = structuredClone(before)
    change(changed)
    save(home + '/pr.json', changed)
    await assert.rejects(reconcileReplies(p, 'original'))
    assert.deepEqual(p, original)
    assert.deepEqual(read(home + '/pr.json'), changed)
  }
})

test('reconciliation leaves independently resolved threads alone', async () => {
  const p = await interruptedReplies(false)
  const pr = read(home + '/pr.json')
  pr.reviewThreads.nodes[1].isResolved = true
  save(home + '/pr.json', pr)
  await reconcileReplies(p, 'original')
  p.block = null
  await processSnapshot(p, await snapshot(p), config(), () => {})
  const threads = read(home + '/pr.json').reviewThreads.nodes
  assert.deepEqual(
    threads.map((t) => [t.isResolved, t.comments.totalCount]),
    [[true, 2], [true, 1], [true, 2]],
  )
})

test('secondary limits defer a batch and legacy blocks recover without duplicate replies', async (t) => {
  const p = await interruptedReplies(true)
  const file = jobFile(p.key)
  const gate = state + '/github-writes.json'
  t.after(() => fs.rmSync(file, { force: true }))
  p.block = 'gh failed (1): gh: You have exceeded a secondary rate limit (HTTP 403)'
  persist(p)
  save(home + '/pr.json', { ...read(home + '/pr.json'), rateLimit: true })
  await tickOne(p.key, true)
  const waiting = read(file)
  assert.equal(waiting.block, null)
  assert.equal(waiting.writeWait, true)
  assert.equal(waiting.replyInProgress, p.pending.messages[2].event.id)
  assert.ok(read(gate).until > Date.now())
  await tickOne(p.key, true)
  assert.deepEqual(read(file), waiting)
  save(file, { ...waiting, last: 0 })
  save(home + '/pr.json', { ...read(home + '/pr.json'), title: 'Updated during cooldown' })
  await tickOne(p.key, true)
  assert.equal(read(file).snapshot.title, 'Updated during cooldown')
  assert.equal(read(file).writeWait, true)
  assert.equal(read(gate).failures, 1)
  save(home + '/pr.json', { ...read(home + '/pr.json'), rateLimit: false })
  save(gate, { starts: [] })
  await tickOne(p.key, true)
  assert.equal(read(file).pending, undefined)
  assert.equal(read(file).writeWait, undefined)
  for (const thread of read(home + '/pr.json').reviewThreads.nodes) {
    assert.equal(thread.comments.totalCount, 2)
    assert.equal(thread.isResolved, true)
  }
})

test('PR Flow findings need a recorded decision but only external bot threads get a reply', async (t) => {
  const { handleTask, nextTask } = await import('../origin.js')
  const { fingerprint } = await import('../github.js')
  const { recall } = await import('../history.js')
  const author = { login: 'me' }
  const body = '🤖 PR Flow · <!-- pr-flow-finding:0123456789abcdef --> Check the guard'
  const thread = (id, author) => ({
    id,
    isResolved: false,
    comments: group([{ id, author, body, updatedAt: 'now' }]),
  })
  save(home + '/pr.json', {
    state: 'OPEN',
    author,
    headRefOid: 'new',
    baseRefOid: 'base',
    headRefName: 'topic',
    baseRefName: 'main',
    commits: { nodes: [] },
    comments: group([]),
    reviews: group([]),
    reviewThreads: group([
      thread('own', author),
      thread('external', { login: 'bot', __typename: 'Bot' }),
    ]),
  })
  const p = {
    key: 'acme/demo#420',
    repo: 'acme/demo',
    root: home,
    number: 420,
    branch: 'topic',
    requests: [],
    decisions: [],
    findings: [],
    seen: [],
    session: 'original',
    rounds: 0,
    status: 'waiting-for-origin',
  }
  t.after(() => fs.rmSync(jobFile(p.key), { force: true }))
  const s = (p.snapshot = await snapshot(p))
  p.task = {
    created: Date.now(),
    revision: fingerprint(s),
    events: s.events,
    answers: [],
    requests: [],
  }
  persist(p)
  const task = await nextTask(() => [p], jobFile, persist, p.session)
  assert.equal(task.publicRepliesRequired, 1)
  assert.deepEqual(
    task.comments.map((c) => [c.delivery, c.decisionRequired]),
    [
      ['internal', true],
      ['github', true],
    ],
  )
  const job = read(jobFile(p.key))
  const act = (cmd, ...args) => handleTask(job, p.session, cmd, args, persist, {})
  await act('decide', '2', 'answer', 'External reply')
  await assert.rejects(act('done', 'answer', 'Checked'), /Missing decision for comment 1/)
  await act('decide', '1', 'reject', 'Internal evidence')
  await act('done', 'answer', 'Checked both')
  const decision = recall(p.key).decisions.at(-1).responses[0]
  assert.equal(decision.delivery, 'internal')
  assert.equal(decision.body, 'Internal evidence')
  assert.equal(decision.findingId, '0123456789abcdef')
  const interrupted = structuredClone(job)
  interrupted.seen.push(s.events[0].id)
  interrupted.replyInProgress = s.events[1].id
  await reconcileReplies(interrupted, p.session)
  await processSnapshot(job, await snapshot(job), config(), () => persist(job))
  const pr = read(home + '/pr.json')
  assert.deepEqual(
    pr.reviewThreads.nodes.map((t) => [t.isResolved, t.comments.totalCount]),
    [
      [true, 1],
      [true, 2],
    ],
  )
  assert.match(pr.reviewThreads.nodes[1].comments.nodes[1].body, /External reply/)
  assert.doesNotMatch(JSON.stringify(pr), /Internal evidence/)
  assert.equal(job.pending, undefined)
})

test('publishReview counts binary candidates and only anchors changed text', async () => {
  const { publishReview, triageBatches } = await import('../review-publication.js')
  const root = fs.mkdtempSync(home + '/binary-')
  await git(root, 'init', '-b', 'topic')
  await git(root, 'config', 'user.email', 'test@example.org')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await git(root, 'config', 'diff.renames', 'true')
  const binary = (name, value) => fs.writeFileSync(root + '/' + name, Buffer.from([0, value]))
  binary('old.png', 1)
  binary('deleted.png', 2)
  binary('changed.png', 3)
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'base')
  const base = await git(root, 'rev-parse', 'HEAD')
  fs.unlinkSync(root + '/deleted.png')
  fs.renameSync(root + '/old.png', root + '/new.png')
  binary('changed.png', 4)
  binary('a"b.png', 5)
  fs.writeFileSync(root + '/one.js', 'code\rBinary files /dev/null and b/missing.png differ\n')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'binary and text changes')
  const head = await git(root, 'rev-parse', 'HEAD')
  const diff = await git(root, 'diff', base, head)
  assert.ok(diff.includes('rename from old.png\nrename to new.png'))
  assert.throws(
    () => triageBatches(diff, [{ ...candidate, file: 'missing.png' }], 120000),
    /anchor/,
  )

  async function publish(names) {
    save(home + '/pr.json', {
      state: 'OPEN',
      author: { login: 'me' },
      headRefOid: head,
      baseRefOid: base,
      baseRefName: 'main',
      headRefName: 'topic',
      reviews: group([]),
      comments: group([]),
      reviewThreads: group([]),
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
    })
    fs.writeFileSync(home + '/sent', '')
    const p = {
      root,
      repo: 'acme/demo',
      key: 'acme/demo#4',
      number: 4,
      branch: 'topic',
      metrics: [],
      seen: [],
    }
    const report = {
      plan: [{ name: 'engineering' }],
      metrics: [{ name: 'engineering' }],
      findings: names.map((file, i) => ({ ...candidate, file, id: String(i + 1).repeat(16) })),
    }
    await publishReview(p, await snapshot(p), config(), report, false, () => {})
    return JSON.parse(fs.readFileSync(home + '/sent', 'utf8'))
  }

  await assert.rejects(publish(['one.js', 'missing.png']), /No valid inline anchor for missing\.png/)
  assert.equal(fs.readFileSync(home + '/sent', 'utf8'), '')
  const only = await publish(['a"b.png'])
  assert.ok(only.body.includes('Skipped 1 binary review candidate without commentable lines.'))
  assert.equal(only.comments, undefined)
  const mixed = await publish([
    'old.png', 'new.png', 'changed.png', 'deleted.png', 'changed.png', 'one.js',
  ])
  assert.ok(mixed.body.includes('Skipped 5 binary review candidates without commentable lines.'))
  assert.deepEqual(
    mixed.comments.map((c) => c.path),
    ['one.js'],
  )
})

test('triage prompt distinguishes changed sides from context at the same number', async () => {
  const { publishReview } = await import('../review-publication.js')
  const root = fs.mkdtempSync(home + '/sides-')
  await git(root, 'init', '-b', 'topic')
  await git(root, 'config', 'user.email', 'test@example.org')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(root + '/one.js', 'old\ndeleted\nkeep\ntail\n')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'base')
  const base = await git(root, 'rev-parse', 'HEAD')
  fs.writeFileSync(root + '/one.js', 'new\nkeep\ntail\nadded\n')
  await git(root, 'commit', '-am', 'change both sides')
  const head = await git(root, 'rev-parse', 'HEAD')
  save(home + '/pr.json', {
    state: 'OPEN',
    author: { login: 'me' },
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    headRefName: 'topic',
    reviews: group([]),
    comments: group([]),
    reviewThreads: group([]),
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
  })
  const p = {
    root,
    repo: 'acme/demo',
    key: 'acme/demo#5',
    number: 5,
    branch: 'topic',
    metrics: [],
    seen: [],
  }
  const report = {
    plan: [{ name: 'engineering' }],
    metrics: [{ name: 'engineering' }],
    findings: [1, 2, 3, 4].map((line) => ({ ...candidate, line, id: String(line).repeat(16) })),
  }
  await publishReview(p, await snapshot(p), config(), report, false, () => {})
  const { candidates } = read(home + '/verification.json')
  const { line, ...context } = report.findings[2]
  assert.deepEqual(candidates, [
    { ...report.findings[0], anchorSides: ['RIGHT', 'LEFT'] },
    { ...report.findings[1], anchorSides: ['LEFT'] },
    { ...context, contextLine: line },
    { ...report.findings[3], anchorSides: ['RIGHT'] },
  ])
})

test('85 findings survive a lost create, rejected batch, restart and lost append in one review', async () => {
  const { sendDraft, publicationContext, revisionId } = await import('../review-publication.js')
  const file = home + '/pr.json'
  const checkpoint = home + '/large.json'
  const writes = state + '/github-writes.json'
  const c = config()
  c.review.batch_delay_seconds = 1
  let p = { root: home, repo: 'demo/example', number: 7, key: 'demo/example#7' }
  const dispatched = []
  const saveNow = () => {
    save(checkpoint, p)
    if (p.reviewDraft?.delivery?.inFlight) dispatched.push(read(checkpoint))
  }
  const run = () => sendDraft(p, c, saveNow)
  const update = changes => save(file, { ...read(file), ...changes })
  const pr = {
    id: 'pr', state: 'OPEN', author: { login: 'me' }, headRefOid: 'head', baseRefOid: 'base',
    headRefName: 'topic', baseRefName: 'main', commits: group([]),
    reviews: group([]), comments: group([]), reviewThreads: group([]),
  }
  save(file, pr)
  save(writes, {})
  save(home + '/sent', '')
  const s = await snapshot(p)
  const findings = Array.from({ length: 85 }, (_, i) => ({
    ...candidate, ...decision, line: i + 1, id: hash(String(i)).slice(0, 16),
  }))
  const revision = revisionId(s)
  p.reviewDraft = {
    revision, ids: findings.map(f => f.id), paths: ['one.js'], round: 1,
    body: payload(s, findings, ['engineering'], 1, revision, false),
    context: publicationContext(s, c, ['one.js']),
  }
  const initial = structuredClone(p)
  const approve = () => {
    const settings = home + '/config/config.yaml'
    save(settings, { watcher: { auto_start: false } })
    const job = jobFile(p.key)
    const reconcile = () => execFileSync(process.execPath, ['cli.js', 'reconcile', p.key, '--approve'], {
      cwd: new URL('../', import.meta.url), stdio: 'pipe',
    })
    try {
      persist({ ...p, block: 'Inspect draft' })
      reconcile()
      p = read(job)
      assert.throws(reconcile, /already in progress/)
    } finally {
      fs.rmSync(settings)
      fs.rmSync(job)
    }
  }
  for (const count of [0, 1]) {
    const small = findings.slice(0, count)
    p = structuredClone(initial)
    p.reviewDraft.body = payload(s, small, ['engineering'], 1, revision, false)
    p.reviewDraft.ids = small.map(item => item.id)
    save(file, pr)
    save(writes, {})
    save(home + '/disconnect', '1')
    await assert.rejects(run(), /gh failed/)
    fs.unlinkSync(home + '/disconnect')
    p = read(checkpoint)
    const delivered = read(file)
    save(file, pr)
    approve()
    assert.equal(await run(), null)
    assert.equal(read(writes).starts.length, 1)
    assert.equal(read(file).reviews.totalCount, 0)
    save(file, delivered)
    assert.deepEqual((await run()).flowReviews, [revision])
    assert.equal(read(file).reviews.totalCount, 1)
  }
  p = structuredClone(initial)
  save(file, pr)
  save(writes, {})
  const settings = home + '/config/config.yaml'
  save(settings, { watcher: { auto_start: false }, review: { batch_delay_seconds: 10 } })
  const job = jobFile(p.key)
  try {
    update({ slowCreate: true })
    persist({ ...p, seen: [], metrics: [] })
    await tickOne(p.key, true)
    const cooling = read(job)
    assert.equal(cooling.writeWait, true, cooling.error)
    assert.ok(cooling.reviewDraft.delivery.nextAt >= Number(fs.readFileSync(home + '/created')) + 10000)
    await tickOne(p.key, true)
    assert.deepEqual(read(job), cooling)
    cooling.reviewDraft.delivery.nextAt = Date.now() - 1
    save(job, cooling)
    await tickOne(p.key, true)
    assert.equal(read(file).reviewThreads.totalCount, 30)
    assert.equal(read(job).reviewDraft.delivery.index, 2)
  } finally {
    fs.rmSync(settings)
    fs.rmSync(job)
  }
  save(file, pr)
  save(writes, {})
  save(home + '/before-post', '1')
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(run(), /GitHub review write failed/)
    assert.equal(p.reviewDraft.delivery.creates, attempt)
    assert.equal(p.reviewDraft.delivery.unsent, true)
    assert.equal(p.reviewDraft.delivery.nextAt, undefined)
  }
  fs.unlinkSync(home + '/before-post')
  await assert.rejects(run(), /creation unconfirmed/)
  assert.equal(read(file).reviews.totalCount, 0)
  // Reconciliation rechecks every anchor on the synthetic revision.
  fake('git', `
if (!process.argv.includes('--name-status')) console.log(
  'diff --git a/one.js b/one.js\\n--- a/one.js\\n+++ b/one.js\\n@@ -0,0 +1,85 @@\\n' + '+line\\n'.repeat(85))
`)
  c.review.batch_delay_seconds = 10
  try {
    for (const deny of [422, 401, 403]) {
      save(writes, {})
      if (deny !== 422) {
        p = structuredClone(initial)
        save(file, { ...pr, deny })
        await assert.rejects(run(), /GitHub review write failed/)
      }
      assert.equal(p.reviewDraft.delivery.unsent, true)
      approve()
      assert.equal(p.reviewDraft.delivery.creates, 0)
      save(file, pr)
      await assert.rejects(run(), /Review batch spacing/)
      assert.equal(read(file).reviews.totalCount, 1)
      assert.equal(p.reviewDraft.delivery.id, '42')
    }
  } finally {
    fs.unlinkSync(home + '/git')
  }
  const restart = async () => {
    p = dispatched.at(-1)
    const now = Date.now()
    const starts = read(writes).starts
    await assert.rejects(run(), /Review batch spacing/)
    p = read(checkpoint)
    assert.equal(p.reviewDraft.delivery.inFlight, undefined)
    assert.ok(p.reviewDraft.delivery.nextAt >= now + 10000)
    assert.deepEqual(read(writes).starts, starts)
    p.reviewDraft.delivery.nextAt = now - 1
  }
  await restart()
  assert.equal(p.reviewDraft.delivery.target, 15)
  await assert.rejects(run(), /Review batch spacing/)
  await restart()
  assert.equal(p.reviewDraft.delivery.target, 30)
  assert.equal(read(file).reviewThreads.totalCount, 30)
  const prior = structuredClone(p.reviewDraft.delivery)
  await assert.rejects(sendDraft(p, c, () => {
    if (p.reviewDraft.delivery.inFlight) p.root = home + '/missing-checkout'
  }), error => error.syscall === 'spawn gh')
  p.root = home
  for (const key of ['target', 'index', 'nextAt', 'inFlight'])
    assert.equal(p.reviewDraft.delivery[key], prior[key])
  c.review.batch_delay_seconds = 1
  save(home + '/sent', '')
  p = structuredClone(initial)
  save(file, { ...pr, invalidCreate: true })
  save(writes, {})
  await assert.rejects(run(), /unexpected end/)
  assert.equal(p.reviewDraft.delivery.lastWrite.reason, 'incomplete-response')
  const { postReview } = await import('../review-batches.js')
  for (const badSubmitId of ['reviews/42', [42]]) {
    update({ badSubmitId })
    save(writes, {})
    const endpoint = 'repos/demo/example/pulls/7/reviews/42/events'
    await assert.rejects(postReview(p, c, endpoint, { event: 'COMMENT', body: p.reviewDraft.body.body }, 1, 0), /unexpected end/)
    assert.equal(p.reviewDraft.delivery.lastWrite.reason, 'incomplete-response')
  }
  p = structuredClone(initial)
  save(file, pr)
  save(writes, {})
  save(home + '/disconnect', '1')
  await assert.rejects(run(), /gh failed/)
  fs.unlinkSync(home + '/disconnect')
  p = read(checkpoint)
  assert.equal(read(file).reviews.nodes[0].comments.length, 15)
  assert.deepEqual((await snapshot(p)).flowReviews, [])
  const visible = read(file)
  save(file, pr)
  approve()
  assert.equal(p.reviewDraft.delivery.target, 15)
  assert.equal(await run(), null)
  assert.equal(read(file).reviews.totalCount, 0)
  save(file, visible)
  update({ rejectAt: 30 })
  await assert.rejects(run(), /GitHub rate limit/)
  p = read(checkpoint)
  const { lastWrite } = p.reviewDraft.delivery
  const reports = files(state + '/diagnostics').map(name => read(name))
  const report = reports.find(entry => entry.reviewWrite?.requestId === 'ABC:123')
  assert.deepEqual(report?.reviewWrite, lastWrite)
  assert.doesNotMatch(JSON.stringify(report), /private validation|Missing guard/)
  assert.equal(lastWrite.status, 429)
  assert.equal(lastWrite.requestId, 'ABC:123')
  assert.equal(lastWrite.index, 3)
  assert.equal(lastWrite.size, 15)
  assert.ok(lastWrite.delayMs >= 149000)
  assert.doesNotMatch(JSON.stringify(p.activity), /private validation|Missing guard/)
  assert.equal(read(file).reviewThreads.totalCount, 30)
  update({ headRefOid: 'moved' })
  await assert.rejects(run(), /PR changed/)
  assert.equal(read(file).reviewThreads.totalCount, 30)
  update({ headRefOid: 'head', rejectAt: null, loseBatch: true })
  save(writes, {}) // simulate expiry in the isolated fake
  await assert.rejects(run(), /gh failed/)
  p = read(checkpoint)
  assert.equal(read(file).reviewThreads.totalCount, 45)
  const midway = read(file)
  const resume = structuredClone(p)
  update({ loseBatch: false })
  const after = await run()
  assert.equal(p.reviewDraft, undefined)
  assert.deepEqual(after.flowReviews, [revision])
  assert.deepEqual(after.flowFindings, initial.reviewDraft.ids)
  assert.equal(new Set(after.events.map(e => e.thread)).size, 85)
  assert.equal(read(file).reviews.totalCount, 1)
  assert.equal(read(file).reviews.nodes[0].comments.length, 85)
  assert.equal(fs.readFileSync(home + '/sent', 'utf8').trim().split('\n').length, 1)

  const completed = read(file)
  const confirmed = p
  p = structuredClone(resume)
  p.reviewDraft.delivery.submitted = true
  save(file, pr)
  approve()
  assert.equal(await run(), null)
  assert.equal(p.reviewDraft.delivery.id, '42')
  assert.equal(read(file).reviews.totalCount, 0)
  save(file, completed)
  assert.deepEqual((await run()).flowReviews, [revision])
  p = confirmed
  for (const replacement of ['', '<!-- pr-flow-threads:bad -->']) {
    const broken = structuredClone(completed)
    broken.reviews.nodes[0].body = broken.reviews.nodes[0].body.replace(/<!-- pr-flow-threads:.* -->/, replacement)
    save(file, broken)
    assert.deepEqual((await snapshot(p)).incompleteReviews, [revision])
  }
  save(file, completed)
  const truncated = read(file)
  truncated.reviewThreads = group(truncated.reviewThreads.nodes.slice(0, 15))
  save(file, truncated)
  await assert.rejects(processSnapshot({ ...p, confirmedReview: null }, await snapshot(p), c, saveNow), /Incomplete PR Flow/)
  await processSnapshot({ ...p, seen: [], metrics: [] }, await snapshot(p), c, saveNow)
  assert.equal(read(file).reviews.totalCount, 1)

  p = resume
  save(file, { ...midway, loseBatch: false, partial: true })
  await assert.rejects(run(), /unexpected end/)
  p = read(checkpoint)
  p.reviewDraft.delivery.quickRetries = 2
  for (let i = 0; i < 2; i++) assert.equal(await run(), null)
  await assert.rejects(run(), /missing comments/)
  assert.equal(read(file).reviewThreads.totalCount, 46)
  assert.equal(read(file).reviews.nodes[0].state, 'PENDING')
  c.review.publish = false
  await assert.rejects(run(), /PR changed/)
  c.review.publish = true
  approve()
  assert.equal(p.reviewDraft.delivery.reconcile, true)
  assert.equal(p.reviewDraft.delivery.confirmed, 45)
  assert.equal(p.reviewDraft.delivery.target, 60)
  update({ partial: false })
  const recovered = await run()
  assert.deepEqual(recovered.flowFindings, initial.reviewDraft.ids)
  assert.equal(new Set(recovered.events.map(event => event.thread)).size, 85)
  c.review.publish = false
  p = initial
  save(file, pr)
  assert.equal(await run(), null)
  assert.equal(read(file).reviews.totalCount, 0)
})

test('verify every page and the current base before appending, redact GraphQL rejections', async () => {
  const { sendDraft, publicationContext, revisionId } = await import('../review-publication.js')
  const file = home + '/pr.json'
  const writes = state + '/github-writes.json'
  const c = config()
  const p = { root: home, repo: 'demo/example', number: 7, key: 'demo/example#7' }
  const pr = {
    id: 'pr', state: 'OPEN', author: { login: 'me' }, headRefOid: 'head', baseRefOid: 'base',
    headRefName: 'topic', baseRefName: 'main', commits: group([]),
    reviews: group([]), comments: group([]), reviewThreads: group([]),
  }
  save(file, pr)
  save(writes, {})
  const s = await snapshot(p)
  const findings = Array.from({ length: 102 }, (_, i) => ({
    ...candidate, ...decision, line: i + 1, id: hash(String(i)).slice(0, 16),
  }))
  const revision = revisionId(s)
  const body = payload(s, findings, ['engineering'], 1, revision, false)
  const delivery = { id: '42', target: 101, confirmed: 90, index: 7, quickRetries: 2, commentChecks: 2 }
  p.reviewDraft = {
    revision, ids: findings.map(f => f.id), paths: ['one.js'], round: 1, body, delivery,
    context: publicationContext(s, c, ['one.js']),
  }
  const run = () => sendDraft(p, c, () => {})
  const comments = structuredClone(body.comments.slice(0, 101))
  pr.reviews = group([{ id: 'review-42', fullDatabaseId: 42, state: 'PENDING', commit: { oid: 'head' },
    author: pr.author, body: body.body, comments }])
  comments[100].body = 'edited'
  save(file, pr)
  await assert.rejects(run(), /body mismatch/)
  comments[100].body = body.comments[100].body
  save(file, { ...pr, moveOnPage: true })
  await assert.rejects(run(), /PR changed during draft verification/)
  assert.equal(read(writes).starts, undefined)
  save(file, { ...pr, graphReject: true })
  save(writes, { until: Date.now() + 60000 })
  await assert.rejects(run(), /GitHub rate limit/)
  assert.equal(delivery.nextAt, undefined)
  assert.equal(delivery.target, 101)
  save(writes, {})
  await assert.rejects(run(), error => {
    assert.match(error.message, /GitHub review write failed/)
    assert.doesNotMatch(error.message, /private validation/)
    return true
  })
  assert.equal(delivery.lastWrite.reason, 'graphql-rejected')
  assert.equal(delivery.lastWrite.index, 8)
  const report = files(state + '/diagnostics').map(name => read(name))
    .find(entry => entry.reviewWrite?.reason === 'graphql-rejected')
  assert.deepEqual(report?.reviewWrite, delivery.lastWrite)
  assert.doesNotMatch(JSON.stringify([report, p.activity]), /private validation|Missing guard/)
})
