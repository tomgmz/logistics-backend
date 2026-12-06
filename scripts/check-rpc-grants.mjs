// Read-only: finds every supabase.rpc('name') in src/ and checks, on the
// database DATABASE_URL points at, that the function exists and that the API's
// role (service_role) may execute it. Also fails when a SECURITY DEFINER
// function the API calls is still executable by anon or authenticated (the
// public key could then run it with the owner's rights).
//
// Usage (in logistics-backend), after every migration:
//   node scripts/check-rpc-grants.mjs .                   (production, .env)
//   node scripts/check-rpc-grants.mjs . .env.e2e          (test database)
//
// Exits 1 when anything fails. Functions only reached through `pool` (runs as
// postgres) are not checked: they need no grant.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const root = path.resolve(process.argv[2] ?? '.')
const envFile = process.argv[3] ?? '.env'
const require = createRequire(path.join(root, 'package.json'))
require('dotenv').config({ path: path.join(root, envFile), quiet: true })
const pg = require('pg')

if (!process.env.DATABASE_URL) {
  console.error(`DATABASE_URL is not set in ${envFile}`)
  process.exit(1)
}

const files = []
const walk = (d) => {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f)
    if (fs.statSync(p).isDirectory()) walk(p)
    else if (/\.(ts|tsx|js|mjs)$/.test(p)) files.push(p)
  }
}
walk(path.join(root, 'src'))

// name -> files that call it
const calls = new Map()
let dynamic = 0
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8')
  const where = path.relative(root, f)
  for (const m of src.matchAll(/\.rpc\(\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|`([A-Za-z0-9_]+)`|([^)\s]))/g)) {
    const name = m[1] ?? m[2] ?? m[3]
    if (!name) {
      dynamic++
      console.log(`FAIL ${where}: .rpc() with a name that is not a literal; this check cannot verify it`)
      continue
    }
    if (!calls.has(name)) calls.set(name, new Set())
    calls.get(name).add(where)
  }
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
await client.connect()
const { rows } = await client.query(
  `select p.proname as name,
          p.oid::regprocedure::text as sig,
          p.prosecdef as definer,
          has_function_privilege('service_role',  p.oid, 'execute') as service_role,
          has_function_privilege('anon',          p.oid, 'execute') as anon,
          has_function_privilege('authenticated', p.oid, 'execute') as authenticated
     from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname = any($1::text[])`,
  [[...calls.keys()]],
)
await client.end()

let bad = dynamic
for (const [name, where] of [...calls].sort(([a], [b]) => a.localeCompare(b))) {
  const used = [...where].join(', ')
  const overloads = rows.filter((r) => r.name === name)
  if (overloads.length === 0) {
    bad++
    console.log(`FAIL ${name}: no such function in public (called in ${used})`)
    continue
  }
  for (const r of overloads) {
    const sig = r.sig.replace(/^public\./, '')
    if (!r.service_role) {
      bad++
      console.log(`FAIL ${sig}: service_role cannot execute it; add "grant execute on function public.${sig} to service_role;" (called in ${used})`)
    }
    if (r.definer && (r.anon || r.authenticated)) {
      bad++
      const who = [r.anon && 'anon', r.authenticated && 'authenticated'].filter(Boolean).join(' and ')
      console.log(`FAIL ${sig}: SECURITY DEFINER but ${who} can execute it; revoke execute from public, anon, authenticated (called in ${used})`)
    }
  }
}

console.log(`\nchecked ${calls.size} RPC functions on ${envFile}, ${bad} failed`)
process.exit(bad ? 1 : 0)
