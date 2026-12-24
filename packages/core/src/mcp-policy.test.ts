import { describe, expect, it } from 'vitest'
import {
  MCP_ARGUMENTS_MAX_BYTES,
  MCP_POLICY,
  boundText,
  canonicalJson,
  classifyMcpAction,
  prettyMcpJson,
  validateMcpArguments,
} from './mcp-policy.js'

function classify(server: string, tool: string, args: Record<string, unknown> = {}) {
  return classifyMcpAction({ server, tool, arguments: args })
}

describe('MCP policy — curated L0 read-only allowlist', () => {
  it.each([
    ['coolify', 'list_applications', {}],
    ['coolify', 'get_infrastructure_overview', {}],
    ['coolify', 'diagnose_app', { query: 'app' }],
    ['coolify', 'logs', { resource: 'application', uuid: 'x' }],
    ['coolify', 'teams', { action: 'get_members', id: 1 }],
    ['coolify', 'application_logs', { uuid: 'x' }],
    ['coolify', 'coolify_url', { resource: 'server', uuid: 'x' }],
    ['coolify', 'search_docs', { query: 'deploy' }],
    ['ha', 'homeassistant__GetLiveContext', {}],
    ['ha', 'llm__GetDateTime', {}],
    ['ha', 'todo__get_items', {}],
    ['ha', 'intent__HassGetState', { name: 'light' }],
    ['truenas', 'list_pools', {}],
    ['truenas', 'get_pool_status', { pool_name: 'tank' }],
    ['truenas', 'get_app_config', { app_name: 'x' }],
    ['truenas', 'get_system_info', {}],
    ['truenas', 'test_connection', {}],
    ['pocketid', 'user_list', {}],
    ['pocketid', 'oidc_client_get', {}],
    ['pocketid', 'audit_log_list_all', {}],
    ['pocketid', 'health_check', {}],
    ['homelable', 'list_nodes', {}],
    ['homelable', 'list_node_summaries', {}],
    ['homelable', 'get_node', { id: 1 }],
    ['homelable', 'search_documentation', { q: 'pve' }],
    ['homelable', 'read_document_revision', { id: 1 }],
    ['github', 'list_pull_requests', { owner: 'o', repo: 'r' }],
    ['github', 'get_me', {}],
    ['github', 'search_code', { query: 'x' }],
    ['github', 'pull_request_read', { owner: 'o', repo: 'r', pullNumber: 1 }],
    ['crowdsec', 'crowdsec_decisions', {}],
    ['crowdsec', 'crowdsec_alert', { id: 1 }],
    ['crowdsec', 'crowdsec_allowlists', {}],
  ])('auto-allows %s.%s at L0', (server, tool, args) => {
    const result = classify(server, tool, args)
    expect(result).toMatchObject({
      tier: 'L0',
      decision: 'auto-allow',
      denied: false,
      unclassified: false,
    })
    expect(result.rule).toMatch(/^L0:mcp:/)
  })
})

describe('MCP policy — explicit L1 reversible mutations', () => {
  it.each([
    ['coolify', 'deploy', { tag_or_uuid: 'app' }],
    ['coolify', 'application', { action: 'update', uuid: 'x' }],
    ['coolify', 'application', { action: 'create_dockerfile', name: 'x' }],
    ['coolify', 'control', { action: 'restart', resource: 'application', uuid: 'x' }],
    ['coolify', 'env_vars', { action: 'update', uuid: 'x', key: 'K', value: 'v' }],
    ['coolify', 'database', { action: 'update', uuid: 'x' }],
    ['coolify', 'deployment', { action: 'rollback_images', uuid: 'x' }],
    ['ha', 'intent__HassTurnOn', { name: 'light' }],
    ['ha', 'intent__HassTurnOff', { name: 'light' }],
    ['ha', 'light__HassLightSet', { brightness: 50 }],
    ['ha', 'climate__HassClimateSetTemperature', { temperature: 21 }],
    ['ha', 'media_player__HassMediaPause', {}],
    ['ha', 'todo__HassListAddItem', { item: 'milk' }],
    ['truenas', 'update_dataset', { dataset: 'tank/x' }],
    ['truenas', 'create_snapshot', { dataset: 'tank/x' }],
    ['truenas', 'start_app', { app_name: 'x' }],
    ['truenas', 'restart_instance', { name: 'vm' }],
    ['pocketid', 'user_update', {}],
    ['pocketid', 'oidc_client_update', {}],
    ['pocketid', 'api_key_create', {}],
    ['pocketid', 'user_group_update_users', {}],
    ['homelable', 'update_node', { id: 1 }],
    ['homelable', 'create_edge', {}],
    ['homelable', 'create_document', {}],
    ['homelable', 'update_document', { id: 1, body: 'x' }],
    ['homelable', 'add_to_zone', {}],
    ['github', 'create_pull_request', {}],
    ['github', 'add_issue_comment', {}],
    ['github', 'create_branch', {}],
    ['github', 'push_files', {}],
    ['github', 'issue_write', {}],
    ['github', 'pull_request_review_write', {}],
    ['crowdsec', 'crowdsec_add_decision', { ip: '203.0.113.1' }],
  ])('prompts %s.%s as L1', (server, tool, args) => {
    const result = classify(server, tool, args)
    expect(result).toMatchObject({
      tier: 'L1',
      decision: 'prompt',
      denied: false,
      unclassified: false,
    })
    expect(result.rule).toMatch(/^L1:mcp:/)
  })
})

describe('MCP policy — explicit L2 destructive/high-impact', () => {
  it.each([
    ['coolify', 'application', { action: 'delete', uuid: 'x' }],
    ['coolify', 'application', { action: 'delete_preview', uuid: 'x' }],
    ['coolify', 'database', { action: 'delete', uuid: 'x' }],
    ['coolify', 'control', { action: 'stop', resource: 'application', uuid: 'x' }],
    ['coolify', 'service', { action: 'stop_application', uuid: 'x' }],
    ['coolify', 'service', { action: 'delete', uuid: 'x' }],
    ['coolify', 'stop_all_apps', { confirm: true }],
    ['coolify', 'scheduled_tasks', { action: 'run_once', uuid: 'x' }],
    ['coolify', 'scheduled_tasks', { action: 'delete', uuid: 'x' }],
    ['coolify', 'storages', { action: 'backup_delete', uuid: 'x' }],
    ['coolify', 'env_vars', { action: 'delete', uuid: 'x' }],
    ['coolify', 'projects', { action: 'delete', uuid: 'x' }],
    ['coolify', 'cloud_tokens', { action: 'delete', uuid: 'x' }],
    ['coolify', 'hetzner', { action: 'create_server' }],
    ['coolify', 'delete_application', {}],
    ['ha', 'cover__HassOpenCover', {}],
    ['ha', 'lock__HassUnlock', {}],
    ['ha', 'vacuum__HassVacuumStop', {}],
    ['truenas', 'delete_dataset', { dataset: 'tank/x' }],
    ['truenas', 'delete_user', {}],
    ['truenas', 'stop_app', {}],
    ['truenas', 'stop_instance', {}],
    ['truenas', 'rollback_snapshot', {}],
    ['pocketid', 'user_delete', {}],
    ['pocketid', 'oidc_client_delete', {}],
    ['pocketid', 'api_key_delete', {}],
    ['homelable', 'delete_node', { id: 1 }],
    ['homelable', 'delete_document', {}],
    ['github', 'delete_file', {}],
    ['github', 'merge_pull_request', {}],
    ['crowdsec', 'crowdsec_delete_decision', {}],
  ])('requires one-shot 🔥 for %s.%s', (server, tool, args) => {
    const result = classify(server, tool, args)
    expect(result).toMatchObject({
      tier: 'L2',
      decision: 'prompt',
      denied: false,
      unclassified: false,
    })
    expect(result.rule).toMatch(/^L2:mcp:/)
  })

  it('hard-denies Coolify API disable', () => {
    const result = classify('coolify', 'system', { action: 'disable_api' })
    expect(result).toMatchObject({
      tier: 'L2',
      decision: 'deny',
      denied: true,
      rule: 'deny:mcp:coolify.system.disable_api',
    })
  })
})

describe('MCP policy — fail closed on unknown/unparseable/sensitive arguments', () => {
  it('unknown server/tool and unlisted actions prompt as unclassified one-shot', () => {
    for (const result of [
      classify('mystery', 'list', {}),
      classify('coolify', 'mystery_tool', {}),
      classify('coolify', 'list_delete', {}),
      classify('coolify', 'application', { action: 'list' }),
      classify('coolify', 'application', {}),
      classify('coolify', 'application', { action: 'delete_application' }),
      classify('coolify', 'application', { action: 123 }),
      classify('github', 'delete_repository', {}),
    ]) {
      expect(result).toMatchObject({
        tier: 'unknown',
        decision: 'prompt',
        denied: false,
        unclassified: true,
      })
      expect(result.rule).toMatch(/^unknown:mcp:/)
    }
  })

  it('never classifies a mutation-like name as L0 and requires valid JSON object args', () => {
    for (const tool of ['delete_application', 'remove_node', 'prune_snapshots', 'destroy_stack', 'reset_connection']) {
      const result = classify('coolify', tool, {})
      expect(result.tier).not.toBe('L0')
    }
    expect(classify('coolify', 'list_applications', {}).tier).toBe('L0')
    expect(classify('coolify', 'list_applications', { action: 'delete' }).tier).toBe('L0')
    for (const bad of [null, [], 'x', 1, { nested: { a: 1 } }]) {
      const result = classifyMcpAction({ server: 'coolify', tool: 'list_applications', arguments: bad })
      if (bad === null || Array.isArray(bad) || typeof bad !== 'object') {
        expect(result).toMatchObject({ tier: 'unknown', decision: 'prompt', unclassified: true })
      } else {
        expect(result.tier).toBe('L0')
      }
    }
  })

  it('escalates credential-reveal read flags to unclassified one-shot prompts', () => {
    for (const [server, tool, args] of [
      ['coolify', 'get_application', { uuid: 'x', reveal: true }],
      ['coolify', 'get_database', { uuid: 'x', reveal: true }],
      ['coolify', 'get_service', { uuid: 'x', reveal: true }],
      ['coolify', 'env_vars', { action: 'list', uuid: 'x', reveal: true, key: 'K' }],
      ['coolify', 'system', { action: 'list_resources', include_full: true, reveal: true }],
      ['coolify', 'system', { action: 'health', reveal: true }],
    ] as const) {
      const result = classify(server, tool, { ...args })
      expect(result).toMatchObject({ tier: 'unknown', decision: 'prompt', unclassified: true })
      expect(result.rule).toContain('unknown:mcp:sensitive:')
    }
    expect(classify('coolify', 'get_application', { uuid: 'x', reveal: false }).tier).toBe('L0')
  })

  it('every configured policy entry classifies consistently with its declared tier', () => {
    const expectedDecision = { L0: 'auto-allow', L1: 'prompt', L2: 'prompt', deny: 'deny', unknown: 'prompt' }
    for (const [server, table] of Object.entries(MCP_POLICY)) {
      for (const [tool, rule] of Object.entries(table)) {
        if (rule.actions) {
          for (const [action, actionPolicy] of Object.entries(rule.actions)) {
            const result = classify(server, tool, { action })
            expect(result.decision, `${server}.${tool}.${action}`).toBe(
              expectedDecision[actionPolicy.tier],
            )
            if (actionPolicy.tier === 'deny') expect(result.denied).toBe(true)
          }
        } else {
          const result = classify(server, tool, {})
          expect(result.decision, `${server}.${tool}`).toBe(expectedDecision[rule.tier])
          if (rule.tier === 'deny') expect(result.denied).toBe(true)
        }
      }
    }
  })
})

describe('MCP argument validation, canonicalization and bounds', () => {
  it('canonicalizes keys deterministically and rejects non-JSON values', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3] } })).toBe('{"a":{"c":[3],"d":2},"b":1}')
    expect(prettyMcpJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}')
    const valid = validateMcpArguments({ b: 1, a: 2 })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.canonical).toBe('{"a":2,"b":1}')
      expect(valid.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(valid.bytes).toBe(13)
    }
    expect(validateMcpArguments('x')).toMatchObject({ ok: false, code: 'INVALID_ARGUMENTS' })
    expect(validateMcpArguments([])).toMatchObject({ ok: false, code: 'INVALID_ARGUMENTS' })
    expect(validateMcpArguments(null)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENTS' })
    expect(validateMcpArguments({ n: Number.NaN })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENTS',
    })
    expect(validateMcpArguments({ u: undefined })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENTS',
    })
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(validateMcpArguments(cyclic)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENTS' })
  })

  it('rejects prototype-polluting __proto__ keys before canonicalization/classification', () => {
    const payload = JSON.parse('{"__proto__":{"action":"list_containers"}}') as Record<string, unknown>
    const result = validateMcpArguments(payload)
    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENTS' })
    if (!result.ok) expect(result.reason).toMatch(/__proto__/)
    // A direct policy check with __proto__ cannot inherit an action or auto-allow L0.
    const classification = classify('coolify', 'service', payload)
    expect(classification).toMatchObject({
      tier: 'unknown',
      decision: 'prompt',
      unclassified: true,
    })
    expect(classify('coolify', 'service', { action: '__proto__' })).toMatchObject({
      tier: 'unknown',
      decision: 'prompt',
      unclassified: true,
    })
    expect(({} as Record<string, unknown>).action).toBeUndefined()
  })

  it('rejects oversized raw or prettified arguments fail-closed', () => {
    const huge = validateMcpArguments({ value: 'x'.repeat(MCP_ARGUMENTS_MAX_BYTES) })
    expect(huge.ok).toBe(false)
    if (!huge.ok) {
      expect(huge.code).toBe('ARGUMENTS_TOO_LONG')
      expect(huge.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    const manyKeys: Record<string, string> = {}
    for (let i = 0; i < 1200; i++) manyKeys[`key_${i}`] = 'v'
    const prettyTooLong = validateMcpArguments(manyKeys)
    expect(prettyTooLong.ok).toBe(false)
    if (!prettyTooLong.ok) {
      expect(prettyTooLong.code).toBe('ARGUMENTS_TOO_LONG')
      expect(prettyTooLong.reason).toMatch(/approval prompt limit/)
    }
  })

  it('bounds audit text with an explicit truncation marker', () => {
    const text = 'a'.repeat(100)
    expect(boundText(text, 200)).toBe(text)
    const bounded = boundText(text, 50)
    expect(bounded.length).toBeLessThanOrEqual(50)
    expect(bounded).toMatch(/truncated: \d+ of 100 characters omitted/)
    expect(boundText('abc', 0)).toBe('')
  })
})
