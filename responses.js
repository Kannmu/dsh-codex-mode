// pi-ai exposes Responses callbacks on streamSimple. DSH currently omits them
// from its adapter options, so supply them only for the matching agent signal.
const bindings = new WeakMap()
const protocols = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses'])

export function bindResponses(ctx) {
  const attached = new Set()
  ctx.on('agent/request', async ({ signal }, next) => {
    const config = await next()
    const adapter = ctx.llm.adapters?.get(config.provider)?.adapter
    if (typeof adapter?.streamWithSnapshot !== 'function') return config
    if (!bindings.has(adapter)) {
      const original = adapter.streamWithSnapshot
      const signals = new WeakSet()
      function stream(request, snapshot) {
        if (!signals.has(request.signal)) return original.call(this, request, snapshot)
        const models = snapshot.models
        const local = Object.create(models)
        local.getModel = models.getModel.bind(models)
        local.streamSimple = (model, context, options) => models.streamSimple(model, context,
          protocols.has(model.api) ? patchOptions(context, options) : options)
        return original.call(this, request, { ...snapshot, models: local })
      }
      adapter.streamWithSnapshot = stream
      bindings.set(adapter, { signals, original, stream, owners: new Set() })
    }
    const binding = bindings.get(adapter)
    binding.signals.add(signal)
    binding.owners.add(ctx)
    attached.add(adapter)
    return config
  })
  ctx.effect(() => () => {
    for (const adapter of attached) {
      const binding = bindings.get(adapter)
      binding.owners.delete(ctx)
      if (binding.owners.size) continue
      if (adapter.streamWithSnapshot === binding.stream) adapter.streamWithSnapshot = binding.original
      bindings.delete(adapter)
    }
  })
}

function patchOptions(context, options) {
  return {
    ...options,
    onPayload(body) {
      const calls = new Set()
      const errors = new Set(context.messages.filter(m => m.role === 'toolResult' && m.isError).map(m => m.toolCallId.split('|')[0]))
      body.tools = body.tools?.map(t => t.name === 'apply_patch' ? { type: 'apply_patch' } : t)
      body.input = body.input.map(item => {
        const { call_id } = item
        if (item.type === 'function_call' && item.name === 'apply_patch') {
          const { operation, id } = JSON.parse(item.arguments)
          if (!operation) return item
          calls.add(call_id)
          return { type: 'apply_patch_call', call_id, id, operation, status: 'completed' }
        }
        if (item.type === 'function_call_output' && calls.has(call_id)) {
          const output = typeof item.output === 'string' ? item.output : item.output.map(block => block.text).join('\n')
          return { type: 'apply_patch_call_output', call_id, output, status: errors.has(call_id) || !output.startsWith('Success.') ? 'failed' : 'completed' }
        }
        return item
      })
      return body
    },
    onProviderStreamEvent(event) {
      const item = event.item
      if (item?.type !== 'apply_patch_call') return
      const { id, operation, call_id, status } = item
      event.item = { type: 'function_call', name: 'apply_patch', call_id, id: `fc_${id}`, status,
        arguments: event.type === 'response.output_item.done' ? JSON.stringify({ id, operation }) : '' }
    },
  }
}

// Add only the DSH envelope. Native tool-fs parses and applies every hunk.
export function preparePatch(exec) {
  const { operation } = exec.arguments ?? {}
  const { type, path, diff } = operation ?? {}
  const label = new Map([['create_file', 'Add'], ['update_file', 'Update'], ['delete_file', 'Delete']]).get(type)
  if (!label || typeof path !== 'string' || !path || /[\r\n]/.test(path)) return { kind: 'deny', reason: 'Expected a Responses apply_patch operation' }
  const lines = ['*** Begin Patch', `*** ${label} File: ${path}`]
  if (type !== 'delete_file') {
    if (typeof diff !== 'string' || /^\*\*\* (?!End of File$)/m.test(diff)) return { kind: 'deny', reason: 'Invalid single-file diff' }
    lines.push(diff.replace(/\r?\n$/, ''))
  }
  lines.push('*** End Patch')
  exec.arguments = Object.freeze({ input: lines.join('\n') })
}
