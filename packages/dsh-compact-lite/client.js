window.__ModuleLoader__.load({
  id: 'dsh-compact-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState, useSyncExternalStore } = React

    const NS = 'compactLiteSettings'
    const PACKAGE_NAME = 'dsh-compact-lite'
    const ENTRY_ID = 'compact-lite'

    const DEFAULTS = {
      preStepEnabled: true,
      triggerMode: 'step',
      thresholdRatio: 0.7,
      retainRatio: 0.16,
      idleEnabled: true,
      idleThresholdRatio: 0.7,
      idleDelayMinutes: 90,
      idleMaxAgeMinutes: 1440,
      compactTool: true,
      pendingDelayMs: 0,
    }

    const FIELDS = [
      { key: 'preStepEnabled', type: 'switch' },
      { key: 'triggerMode', type: 'choice', options: [
        { value: 'step', labelKey: 'triggerModeStep' },
        { value: 'turn', labelKey: 'triggerModeTurn' },
      ] },
      { key: 'thresholdRatio', type: 'number', kind: 'ratio' },
      { key: 'retainRatio', type: 'number', kind: 'ratio' },
      { key: 'idleEnabled', type: 'switch' },
      { key: 'idleThresholdRatio', type: 'number', kind: 'ratio' },
      { key: 'idleDelayMinutes', type: 'number', kind: 'minutes' },
      { key: 'idleMaxAgeMinutes', type: 'number', kind: 'minutes' },
      { key: 'compactTool', type: 'switch' },
      { key: 'pendingDelayMs', type: 'number', kind: 'integer' },
    ]
    const FIELDS_BY_KEY = Object.fromEntries(FIELDS.map(field => [field.key, field]))
    const SECTIONS = [
      { id: 'f1', title: 'f1Title', hint: 'f1Hint', keys: ['preStepEnabled', 'triggerMode', 'thresholdRatio', 'retainRatio'] },
      { id: 'f2', title: 'f2Title', hint: 'f2Hint', keys: ['idleEnabled', 'idleThresholdRatio', 'idleDelayMinutes', 'idleMaxAgeMinutes'] },
      { id: 'f3', title: 'f3Title', hint: 'f3Hint', keys: ['compactTool', 'pendingDelayMs'] },
    ]

    const EN = {
      summary: 'Compacts long sessions before a model request, while idle, or on model request.',
      intro: 'Saved changes take effect immediately. The native compaction backend, its own trigger, and /compact remain unchanged.',
      unavailable: 'This plugin is not running, so its settings are unavailable.',
      readOnly: 'This profile accepts configuration read-only.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The profile did not accept these values. Your edits are kept so you can correct them.',
      invalidRequired: 'Enter a value.',
      invalidNumber: 'Enter a number.',
      invalidRatio: 'Enter a number greater than 0 and at most 0.99.',
      invalidMinutes: 'Enter a non-negative number.',
      invalidInteger: 'Enter a non-negative whole number.',
      invalidChoice: 'Choose one of the available options.',
      invalidRetain: 'The retained tail ratio must be smaller than the F1 trigger ratio.',
      f1Title: 'F1 · Early compaction',
      f1Hint: 'Compacts before the next model request once the F1 trigger ratio is reached at the selected trigger timing. The native trigger remains in place as a fallback.',
      f2Title: 'F2 · Idle compaction',
      f2Hint: 'Runs only after the idle delay when the session still meets the independent F2 ratio and is not older than the maximum idle age.',
      f3Title: 'F3 · Model-requested compaction',
      f3Hint: 'Registers compact_context. Its description is injected through the tool definition on every model request and stays registered while this switch is on; only turning it off or disabling the plugin removes it.',
      preStepEnabledLabel: 'Enable F1 early compaction',
      preStepEnabledHint: 'Off turns off only F1. F2 and F3 keep working independently.',
      triggerModeLabel: 'F1 trigger timing',
      triggerModeHint: 'Step timing checks before every model request, including later steps in a turn. Turn timing checks only before the first model request of each new turn. Default: step-to-step. The native trigger remains as a fallback.',
      triggerModeStep: 'Before every step',
      triggerModeTurn: 'Only before a new turn’s first step',
      thresholdRatioLabel: 'F1 trigger ratio',
      thresholdRatioHint: 'Measured context reaches contextWindow × this value. Default 0.7.',
      retainRatioLabel: 'F1 retained tail ratio',
      retainRatioHint: 'Share of the context window kept verbatim after an early compaction. Must be below the F1 trigger ratio. Default 0.16.',
      idleEnabledLabel: 'Enable F2 idle compaction',
      idleEnabledHint: 'Off turns off only F2. F1 and F3 keep working independently.',
      idleThresholdRatioLabel: 'F2 trigger ratio',
      idleThresholdRatioHint: 'Measured context reaches contextWindow × this value. Independent from F1. Default 0.7.',
      idleDelayMinutesLabel: 'F2 idle delay (minutes)',
      idleDelayMinutesHint: 'How long the session must stay idle before F2 checks it. Fractional minutes are allowed. Default 90.',
      idleMaxAgeMinutesLabel: 'F2 maximum idle age (minutes)',
      idleMaxAgeMinutesHint: 'Sessions whose latest activity is older than this are skipped by F2. Set 0 to remove the limit. Fractional minutes are allowed. Default 1440 (24 hours).',
      compactToolLabel: 'Enable F3 compact_context tool',
      compactToolHint: 'The tool tells the model when to request compaction. Off removes the tool and cancels pending F3 requests.',
      pendingDelayMsLabel: 'F3 delay after idle (ms)',
      pendingDelayMsHint: 'How long to wait after the calling turn ends and the session becomes idle. 0 starts immediately. Does not use the F2 delay.',
    }

    const ZH = {
      summary: '在模型请求前、空闲后或模型主动申请时压缩长会话。',
      intro: '保存后立即生效。原生压缩后端、原生触发和 /compact 保持不变。',
      unavailable: '插件当前未运行，暂时无法修改设置。',
      readOnly: '当前 profile 的配置为只读。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '当前 profile 未接受这些值，已保留你的修改以便继续调整。',
      invalidRequired: '请填写数值。',
      invalidNumber: '请输入数字。',
      invalidRatio: '请输入大于 0 且不超过 0.99 的数字。',
      invalidMinutes: '请输入非负数。',
      invalidInteger: '请输入非负整数。',
      invalidChoice: '请选择可用的选项。',
      invalidRetain: 'F1 保留尾部比例必须小于 F1 触发比例。',
      f1Title: 'F1 · 提前压缩',
      f1Hint: '达到 F1 触发比例后，在所选的触发时机对应的模型请求前压缩旧历史；原生触发仍作为兜底。',
      f2Title: 'F2 · 空闲压缩',
      f2Hint: '空闲达到延迟后检查；会话仍需达到独立的 F2 触发比例，且最近活动时间不能早于最大闲置时长。',
      f3Title: 'F3 · 模型主动申请压缩',
      f3Hint: '注册 compact_context。其说明通过工具定义在每次模型请求时注入；只要此开关打开且插件未禁用，它就始终存在。只有关闭 F3 或禁用插件才会移除。',
      preStepEnabledLabel: '启用 F1 提前压缩',
      preStepEnabledHint: '关闭只影响 F1，F2 与 F3 仍独立工作。',
      triggerModeLabel: 'F1 触发时机',
      triggerModeHint: 'step 间：每个模型请求前都检查，包括轮内工具调用后的后续 step。轮次间：只在新轮次首个 step 的模型请求前检查。默认 step 间。原生触发仍作为兜底。',
      triggerModeStep: '每个 step 前',
      triggerModeTurn: '仅新轮次首个 step 前',
      thresholdRatioLabel: 'F1 触发比例',
      thresholdRatioHint: '当前上下文达到 contextWindow × 此值。默认 0.7。',
      retainRatioLabel: 'F1 保留尾部比例',
      retainRatioHint: '提前压缩时按原样保留的尾部占上下文窗口比例，必须小于 F1 触发比例。默认 0.16。',
      idleEnabledLabel: '启用 F2 空闲压缩',
      idleEnabledHint: '关闭只影响 F2，F1 与 F3 仍独立工作。',
      idleThresholdRatioLabel: 'F2 触发比例',
      idleThresholdRatioHint: '当前上下文达到 contextWindow × 此值，独立于 F1。默认 0.7。',
      idleDelayMinutesLabel: 'F2 空闲等待（分钟）',
      idleDelayMinutesHint: '会话保持空闲多久后开始 F2 检查；可填小数。默认 90。',
      idleMaxAgeMinutesLabel: 'F2 最大闲置时长（分钟）',
      idleMaxAgeMinutesHint: '最近活动早于该时长的会话会被 F2 跳过；设为 0 表示不限制；可填小数。默认 1440（24 小时）。',
      compactToolLabel: '启用 F3 compact_context 工具',
      compactToolHint: '该工具向模型说明何时申请压缩；关闭会移除工具并取消尚未执行的 F3 请求。',
      pendingDelayMsLabel: 'F3 空闲后延迟（毫秒）',
      pendingDelayMsHint: '调用工具的轮次结束并进入空闲后再等待多久执行；0 表示立即执行，不使用 F2 的延迟。',
    }

    const CSS = [
      '.cl-root { display: flex; flex-direction: column; min-width: 0; padding: 4px 0 16px; font-size: 13px; color: var(--dsw-alias-label-primary); }',
      '.cl-intro { margin: 0 0 8px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }',
      '.cl-readonly, .cl-unavailable { margin: 0 0 12px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }',
      '.cl-section { padding: 16px 0; }',
      '.cl-section + .cl-section { border-top: 0.5px solid var(--dsw-alias-border-l2); }',
      '.cl-section-title { margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }',
      '.cl-section-hint { margin: 4px 0 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }',
      '.cl-rows { margin-top: 8px; }',
      '.cl-rows > * + * { border-top: 0.5px solid var(--dsw-alias-border-l2); }',
      '.cl-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; min-width: 0; }',
      '.cl-label, .cl-switch-label { flex: 1; min-width: 0; font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }',
      '.cl-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }',
      '.cl-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }',
      '.cl-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }',
      '.cl-select { cursor: pointer; }',
      '.cl-input-invalid { border-color: var(--dsw-alias-state-error-primary); }',
      '.cl-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }',
      '.cl-invalid { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }',
      '.cl-switch-row { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }',
      '.cl-switch-head { display: flex; align-items: flex-start; gap: 16px; }',
      '.cl-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }',
      ".cl-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }",
      '.cl-switch:disabled { cursor: default; opacity: 0.5; }',
      '.cl-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }',
      '.cl-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }',
      ".cl-switch[aria-checked='false'] .cl-thumb { background: var(--dsw-alias-switch-thumb); }",
      ".cl-switch[aria-checked='true'] .cl-thumb { transform: translateX(16px); }",
      '.cl-footer { display: flex; align-items: center; gap: 8px; padding-top: 16px; }',
      '.cl-failed { flex: 1; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }',
      '.cl-save { appearance: none; border: 1px solid transparent; border-radius: var(--dsw-radius-md); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }',
      '.cl-save:disabled { opacity: 0.4; cursor: default; }',
      '.cl-save:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
    ].join('\n')

    function seedDraft(state) {
      const value = state !== null && typeof state === 'object' && state.value !== null && typeof state.value === 'object' ? state.value : {}
      const draft = {}
      for (const field of FIELDS) {
        const raw = value[field.key]
        if (field.type === 'switch') draft[field.key] = typeof raw === 'boolean' ? raw : DEFAULTS[field.key]
        else if (field.type === 'choice') draft[field.key] = field.options.some(option => option.value === raw) ? raw : DEFAULTS[field.key]
        else draft[field.key] = String(typeof raw === 'number' ? raw : DEFAULTS[field.key])
      }
      return draft
    }

    function canonical(field, value) {
      if (field.type === 'switch') return value === true ? 'true' : 'false'
      if (field.type === 'choice') return String(value)
      const text = String(value).trim()
      if (text === '') return ''
      const number = Number(text)
      return Number.isFinite(number) ? String(number) : text
    }

    function serializeDraft(draft) {
      return JSON.stringify(FIELDS.map(field => canonical(field, draft[field.key])))
    }

    function validateDraft(draft, t) {
      const errors = {}
      const values = {}
      for (const field of FIELDS) {
        if (field.type === 'switch') {
          values[field.key] = draft[field.key] === true
          continue
        }
        if (field.type === 'choice') {
          if (!field.options.some(option => option.value === draft[field.key])) {
            errors[field.key] = t('invalidChoice')
            continue
          }
          values[field.key] = draft[field.key]
          continue
        }
        const text = String(draft[field.key]).trim()
        if (text === '') {
          errors[field.key] = t('invalidRequired')
          continue
        }
        const number = Number(text)
        if (!Number.isFinite(number)) {
          errors[field.key] = t('invalidNumber')
          continue
        }
        if (field.kind === 'ratio') {
          if (!(number > 0 && number <= 0.99)) {
            errors[field.key] = t('invalidRatio')
            continue
          }
        } else if (field.kind === 'minutes') {
          if (!(number >= 0)) {
            errors[field.key] = t('invalidMinutes')
            continue
          }
        } else if (!Number.isInteger(number) || number < 0) {
          errors[field.key] = t('invalidInteger')
          continue
        }
        values[field.key] = number
      }
      if (errors.thresholdRatio === undefined && errors.retainRatio === undefined && !(values.retainRatio < values.thresholdRatio)) {
        errors.retainRatio = t('invalidRetain')
      }
      return { errors, values, valid: Object.keys(errors).length === 0 }
    }

    function Switch({ label, checked, disabled, describedBy, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        'aria-describedby': describedBy,
        className: 'cl-switch',
        disabled,
        onClick: () => { onChange(!checked) },
      }, h('span', { className: 'cl-thumb' }))
    }

    function SettingsPage(props) {
      const { t, view, configForm } = props
      const state = useSyncExternalStore(configForm.subscribe, configForm.getSnapshot)
      const [draft, setDraft] = useState(() => seedDraft(state))
      const [saving, setSaving] = useState(false)
      const [failed, setFailed] = useState(false)
      const draftRef = useRef(draft)
      draftRef.current = draft
      const revisionRef = useRef(state?.revision)
      const baselineRef = useRef(serializeDraft(seedDraft(state)))

      useEffect(() => {
        if (state === undefined || state.revision === revisionRef.current) return
        const wasClean = serializeDraft(draftRef.current) === baselineRef.current
        revisionRef.current = state.revision
        const next = seedDraft(state)
        baselineRef.current = serializeDraft(next)
        if (wasClean) setDraft(next)
      }, [state?.revision])

      if (view === 'summary') return t('summary')
      if (state === undefined || state.status !== 'ready') {
        return h('p', { className: 'cl-unavailable', role: 'status' }, t('unavailable'))
      }

      const baseline = serializeDraft(seedDraft(state))
      const check = validateDraft(draft, t)
      const dirty = serializeDraft(draft) !== baseline
      const disabled = !state.writable || saving
      const edit = (key, value) => {
        setFailed(false)
        setDraft(current => ({ ...current, [key]: value }))
      }

      async function save() {
        if (disabled || saving || !dirty || !check.valid) return
        const current = seedDraft(state)
        const ops = []
        for (const field of FIELDS) {
          if (canonical(field, draft[field.key]) === canonical(field, current[field.key])) continue
          ops.push({ op: 'set', path: [field.key], value: check.values[field.key] })
        }
        if (ops.length === 0) return
        setSaving(true)
        setFailed(false)
        try {
          const accepted = await configForm.mutate(ops, state.revision)
          if (accepted) {
            const next = {}
            for (const field of FIELDS) {
              const value = check.values[field.key]
              next[field.key] = field.type === 'switch' ? value : String(value)
            }
            setDraft(next)
          } else {
            setFailed(true)
          }
        } catch (_error) {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      return h('div', { className: 'cl-root', 'data-compact-lite-settings': '' },
        h('style', null, CSS),
        h('p', { className: 'cl-intro' }, t('intro')),
        state.writable ? null : h('p', { className: 'cl-readonly', role: 'status' }, t('readOnly')),
        SECTIONS.map(section => h('section', { key: section.id, className: 'cl-section' },
          h('h4', { className: 'cl-section-title' }, t(section.title)),
          h('p', { className: 'cl-section-hint' }, t(section.hint)),
          h('div', { className: 'cl-rows' }, section.keys.map(key => {
            const field = FIELDS_BY_KEY[key]
            const error = check.errors[key]
            const id = `compact-lite-${section.id}-${key}`
            const messageId = `${id}-message`
            if (field.type === 'switch') {
              return h('div', { className: 'cl-switch-row', key },
                h('div', { className: 'cl-switch-head' },
                  h('span', { className: 'cl-switch-label' }, t(`${key}Label`)),
                  h(Switch, { label: t(`${key}Label`), checked: draft[key] === true, disabled, describedBy: messageId, onChange: value => edit(key, value) })
                ),
                h('p', { className: 'cl-hint', id: messageId }, t(`${key}Hint`))
              )
            }
            if (field.type === 'choice') {
              return h('div', { className: 'cl-field', key },
                h('label', { className: 'cl-label', htmlFor: id }, t(`${key}Label`)),
                h('select', {
                  id,
                  className: error === undefined ? 'cl-input cl-select' : 'cl-input cl-select cl-input-invalid',
                  value: draft[key],
                  disabled,
                  'aria-invalid': error === undefined ? undefined : true,
                  'aria-describedby': messageId,
                  onChange: event => edit(key, event.target.value),
                }, field.options.map(option => h('option', { key: option.value, value: option.value }, t(option.labelKey)))),
                h('p', { id: messageId, className: error === undefined ? 'cl-hint' : 'cl-invalid' }, error === undefined ? t(`${key}Hint`) : error)
              )
            }
            return h('div', { className: 'cl-field', key },
              h('label', { className: 'cl-label', htmlFor: id }, t(`${key}Label`)),
              h('input', {
                id,
                className: error === undefined ? 'cl-input' : 'cl-input cl-input-invalid',
                type: 'text',
                inputMode: field.kind === 'ratio' ? 'decimal' : 'numeric',
                autoComplete: 'off',
                spellCheck: false,
                value: draft[key],
                disabled,
                'aria-invalid': error === undefined ? undefined : true,
                'aria-describedby': messageId,
                onChange: event => edit(key, event.target.value),
              }),
              h('p', { id: messageId, className: error === undefined ? 'cl-hint' : 'cl-invalid' }, error === undefined ? t(`${key}Hint`) : error)
            )
          }))
        )),
        h('div', { className: 'cl-footer' },
          failed ? h('p', { className: 'cl-failed', role: 'status' }, t('saveFailed')) : null,
          h('button', { type: 'button', className: 'cl-save', disabled: disabled || saving || !dirty || !check.valid, onClick: () => { void save() } }, saving ? t('saving') : t('save'))
        )
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }))
        ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => {
          const configForm = ctx.configForms.get(ENTRY_ID)
          const injectedForm = {
            subscribe: listener => configForm.subscribe(listener),
            getSnapshot: () => configForm.getSnapshot(),
            mutate: (ops, revision) => configForm.mutate(ops, revision),
          }
          return ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: PACKAGE_NAME,
            locale: NS,
            inject: () => ({ configForm: injectedForm }),
          }, SettingsPage))
        }))
      },
    }
  },
})
