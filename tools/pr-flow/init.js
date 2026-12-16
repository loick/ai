import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { stringify } from 'yaml'
import { check, configDir, defaults } from './store.js'

async function configure(data, file) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const lines = terminal[Symbol.asyncIterator]()
  terminal.on('SIGINT', () => terminal.close())
  async function ask(question, fallback, valid, hint) {
    for (;;) {
      process.stdout.write(question + (fallback ? ' [' + fallback + ']' : '') + ' › ')
      const { done, value } = await lines.next()
      if (done || value.trim().toLowerCase() === 'q') {
        throw new Error('Configuration annulée. Aucun fichier créé.')
      }
      const answer = value.trim() || fallback
      if (valid(answer)) {
        return answer
      }
      console.log(hint)
    }
  }
  async function choose(label, choices, initial) {
    const keys = Object.keys(choices)
    console.log('\n' + label)
    keys.forEach((key, index) => console.log('  ' + (index + 1) + '. ' + choices[key]))
    const index = await ask(
      'Choix',
      String(keys.indexOf(initial) + 1),
      (answer) => keys.some((_, i) => String(i + 1) === answer),
      'Choisis un numéro de la liste.',
    )
    return keys[Number(index) - 1]
  }
  async function count(label, initial, max = Number.MAX_SAFE_INTEGER) {
    const answer = await ask(
      label,
      String(initial),
      (value) => /^[1-9][0-9]*$/.test(value) && Number(value) <= max,
      max === Number.MAX_SAFE_INTEGER
        ? 'Entre un entier positif.'
        : 'Entre un entier de 1 à ' + max + '.',
    )
    return Number(answer)
  }
  async function yes(label, initial) {
    const answer = await ask(
      label + ' (o/n)',
      initial ? 'o' : 'n',
      (value) => /^(o|oui|y|yes|n|non|no)$/i.test(value),
      'Réponds par oui ou non.',
    )
    return /^[oy]/i.test(answer)
  }
  try {
    console.log(
      'PR Flow  ·  Configuration personnelle\nEntrée accepte la valeur proposée. Tape q pour annuler.',
    )
    const storage = await choose(
      'Où conserver les métriques des PR clôturées ?',
      {
        local: 'Sur cette machine',
        git: 'Dans un clone GitHub privé existant',
        disabled: 'Ne rien conserver',
      },
      'local',
    )
    data.history.storage = storage
    data.history.enabled = storage !== 'disabled'
    if (storage === 'git') {
      console.log(
        'Le watcher synchronisera automatiquement intentions, discussions observées, décisions et métriques dans le dépôt privé.',
      )
      const resolve = (value) => path.resolve(value.replace(/^~(?=\/)/, os.homedir()))
      data.history.directory = resolve(
        await ask(
          'Chemin du clone dédié',
          '',
          (value) => value && fs.existsSync(path.join(resolve(value), '.git')),
          'Indique la racine d’un clone Git existant.',
        ),
      )
    }
    const providers = await choose(
      'Quels agents utiliser avec tes abonnements ?',
      {
        codex: 'Codex',
        claude: 'Claude Code',
        both: 'Codex et Claude Code',
      },
      'codex',
    )
    data.providers.codex.enabled = providers !== 'claude'
    data.providers.claude.enabled = providers !== 'codex'
    if (providers === 'both') {
      data.routing.prefer_model_diversity = await yes(
        'Privilégier un autre fournisseur que celui de l’auteur ?',
        true,
      )
    }
    data.routing.strategy = await choose(
      'Quelle profondeur de review par défaut ?',
      {
        balanced: 'Équilibrée',
        economy: 'Économique',
        thorough: 'Approfondie',
      },
      'balanced',
    )
    data.lifecycle.mode = await choose(
      'Comment publier les PR par défaut ?',
      {
        draft: 'Draft, passage en review et merge manuels',
        ready: 'Passage automatique en review, merge manuel',
        'auto-merge': 'Merge automatique sous conditions pour tous les repos sans surcharge',
      },
      'draft',
    )
    const limits = data.concurrency
    limits.max_agents = await count('Combien d’agents en parallèle au total ?', limits.max_agents)
    limits.max_agents_per_pr = await count(
      'Combien au maximum par PR ?',
      Math.min(limits.max_agents, limits.max_agents_per_pr),
      limits.max_agents,
    )
    data.review.max_rounds = await count(
      'Combien de rounds avant de te rendre la main ?',
      data.review.max_rounds,
    )
    data.notifications.native = await yes('Activer les notifications système de secours ?', true)
    data.evaluation.enabled = await yes(
      'Comparer ponctuellement deux reviews (5 %, jusqu’à 5 essais par repo et par mois) ?',
      false,
    )
    console.log('\nConfiguration proposée pour ' + file)
    console.table({
      Historique: data.history.directory || storage,
      Agents: Object.keys(data.providers)
        .filter((key) => data.providers[key].enabled)
        .join(' + '),
      Diversité: data.routing.prefer_model_diversity && providers === 'both',
      Stratégie: data.routing.strategy,
      Publication: data.lifecycle.mode,
      'Agents simultanés': limits.max_agents,
      'Agents par PR': limits.max_agents_per_pr,
      Rounds: data.review.max_rounds,
      Notifications: data.notifications.native,
      Comparaisons: data.evaluation.enabled,
    })
    console.log('Linear et le recours aux API payantes restent désactivés.')
    return await yes('Enregistrer cette configuration ?', data.lifecycle.mode !== 'auto-merge')
  } finally {
    terminal.close()
  }
}

export async function initialize(opt) {
  const file = path.join(configDir, 'config.yaml')
  check(
    !fs.existsSync(file),
    'Configuration existante. Utilise pr-flow config show ou pr-flow config set.',
  )
  const data = structuredClone(defaults)
  const scripted =
    opt['non-interactive'] || opt.storage !== undefined || opt.directory !== undefined || opt.json
  check(!(scripted && opt.interactive), 'Options incompatibles avec --interactive')
  if (opt.interactive || (!scripted && process.stdin.isTTY && process.stdout.isTTY)) {
    if (!(await configure(data, file))) {
      return 'Configuration annulée. Aucun fichier créé.'
    }
  } else {
    data.history.storage = opt.storage ?? 'local'
    data.history.enabled = data.history.storage !== 'disabled'
    if (opt.directory) data.history.directory = path.resolve(opt.directory)
    check(['local', 'disabled', 'git'].includes(data.history.storage), 'Invalid storage')
    check(data.history.storage !== 'git' || opt.directory, 'Provide --directory')
  }
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(file, stringify(data), { flag: 'wx', mode: 0o600 })
  return file
}
