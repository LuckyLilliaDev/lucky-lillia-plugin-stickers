// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SchemaSettings, usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'

const PRESET_MOODS = ['开心', '无语', '震惊', '生气', '委屈', '嘲讽', '疑惑', '点赞', '卖萌', '躺平']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 }
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const mutedStyle = { fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' }
const errorStyle = { color: 'rgb(239 68 68)', fontSize: 12, overflowWrap: 'anywhere' }
const nowrapBtn = { flexShrink: 0, whiteSpace: 'nowrap' }

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function isUntagged(item) {
  return item.taggedBy === 'filename' || (!item.mood && (!item.tags || !item.tags.length) && !item.scene)
}

function TagBadge({ item }) {
  if (item.taggedBy === 'manual') {
    return h('span', {
      style: { fontSize: 11, padding: '2px 7px', borderRadius: 999, background: 'rgba(34, 197, 94, 0.16)', color: 'rgb(22 163 74)', whiteSpace: 'nowrap' },
    }, '已人工打标')
  }
  if (item.taggedBy === 'ai') {
    return h('span', {
      style: { fontSize: 11, padding: '2px 7px', borderRadius: 999, background: 'rgba(59, 130, 246, 0.16)', color: 'rgb(37 99 235)', whiteSpace: 'nowrap' },
    }, 'AI 预填')
  }
  return h('span', {
    style: { fontSize: 11, padding: '2px 7px', borderRadius: 999, background: 'rgba(245, 158, 11, 0.18)', color: 'rgb(217 119 6)', whiteSpace: 'nowrap' },
  }, '待打标')
}

function TagDialog({ item, hasAi, hasPrev, hasNext, onClose, onSaved, onDeleted, onNavigate }) {
  const ctx = usePluginContext()
  const titleId = useId()
  const [name, setName] = useState(item.name || '')
  const [mood, setMood] = useState(item.mood || '')
  const [tagsText, setTagsText] = useState((item.tags || []).join(', '))
  const [caption, setCaption] = useState(item.caption || '')
  const [scene, setScene] = useState(item.scene || '')
  const [category, setCategory] = useState(item.category || '')
  const [saving, setSaving] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setName(item.name || '')
    setMood(item.mood || '')
    setTagsText((item.tags || []).join(', '))
    setCaption(item.caption || '')
    setScene(item.scene || '')
    setCategory(item.category || '')
    setSaving(false)
    setAiBusy(false)
    setConfirmDelete(false)
    setError('')
  }, [item.id])

  const save = async (goNext = false) => {
    setSaving(true)
    setError('')
    try {
      const data = await ctx.api(`/api/stickers/item/${encodeURIComponent(item.id)}`, {
        method: 'PUT',
        body: { name, mood, tags: tagsText, caption, scene, category },
      })
      ctx.toast('标签已保存', 'success')
      onSaved(data.item, goNext)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const runAiPrefill = async () => {
    setAiBusy(true)
    setError('')
    try {
      const data = await ctx.api(`/api/stickers/ai-tag/${encodeURIComponent(item.id)}`, {
        method: 'POST',
        body: { apply: false },
      })
      const s = data.suggested || {}
      if (s.name) setName(s.name)
      if (s.mood) setMood(s.mood)
      if (Array.isArray(s.tags) && s.tags.length) setTagsText(s.tags.join(', '))
      if (typeof s.caption === 'string') setCaption(s.caption)
      if (s.scene) setScene(s.scene)
      ctx.toast('AI 已预填标签，核对后点击保存即可', 'success')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setAiBusy(false)
    }
  }

  const remove = async () => {
    setSaving(true)
    setError('')
    try {
      await ctx.api(`/api/stickers/item/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
      ctx.toast('已删除表情包', 'success')
      onDeleted(item.id)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [])

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault()
        onClose()
      } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !saving) {
        event.preventDefault()
        void save(hasNext)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
    }
  }, [saving, hasNext, name, mood, tagsText, caption, scene, category])

  const imgSrc = ctx.authUrl(`/api/stickers/file/${encodeURIComponent(item.id)}`)

  return createPortal(
    h('div', {
      'data-plugin-ui': ctx.plugin.name,
      style: {
        position: 'fixed', inset: 0, zIndex: 10000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 'clamp(10px, 3vw, 18px)',
        background: 'rgba(0, 0, 0, 0.42)',
        WebkitBackdropFilter: 'blur(4px)', backdropFilter: 'blur(4px)',
      },
      onMouseDown: (e) => { if (e.target === e.currentTarget && !saving) onClose() },
    },
      h('div', {
        role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId,
        className: 'card glass-thick',
        style: {
          width: 760, maxWidth: '100%', maxHeight: 'calc(100dvh - 24px)',
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
        },
      },
        // Header
        h('div', {
          className: 'border-theme-divider',
          style: { ...row, justifyContent: 'space-between', padding: '14px 18px', borderBottomWidth: 1, flexShrink: 0 },
        },
          h('div', { style: row },
            h('h3', { id: titleId, className: 'text-base font-semibold text-theme', style: { margin: 0 } }, '编辑表情包标签'),
            h(TagBadge, { item }),
          ),
          h('button', {
            type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
            disabled: saving, onClick: onClose,
          }, '关闭'),
        ),

        // Body
        h('div', {
          style: {
            padding: '16px 18px', overflowY: 'auto', minHeight: 0,
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 18, alignItems: 'start',
          },
        },
          // Left: image preview + meta
          h('div', { style: stack },
            h('div', {
              className: 'rounded-xl bg-theme-item border border-theme-divider',
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                minHeight: 220, maxHeight: 320, padding: 12, overflow: 'hidden',
              },
            },
              h('img', {
                src: imgSrc,
                alt: name || item.id,
                style: { maxWidth: '100%', maxHeight: 296, objectFit: 'contain', borderRadius: 8 },
              }),
            ),
            h('div', { className: 'text-theme-muted', style: mutedStyle },
              `ID: ${item.id} · ${item.mime} · ${formatBytes(item.size)} · 已发送 ${item.useCount || 0} 次`),
            h('div', { style: row },
              hasAi && h('button', {
                type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                disabled: aiBusy || saving, onClick: runAiPrefill,
              }, aiBusy ? 'AI 识别中…' : 'AI 识别预填'),
              !confirmDelete
                ? h('button', {
                    type: 'button', className: 'btn-glass text-xs text-red-500', style: nowrapBtn,
                    disabled: saving, onClick: () => setConfirmDelete(true),
                  }, '删除表情')
                : h(Fragment, null,
                    h('button', {
                      type: 'button', className: 'btn-glass text-xs text-red-500', style: nowrapBtn,
                      disabled: saving, onClick: remove,
                    }, '确认删除'),
                    h('button', {
                      type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                      disabled: saving, onClick: () => setConfirmDelete(false),
                    }, '取消'),
                  ),
            ),
          ),

          // Right: tagging form
          h('div', { style: stack },
            h('label', { style: { ...stack, gap: 4 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '名称'),
              h('input', {
                className: 'input-field text-sm', value: name,
                placeholder: '例如：猫猫无语凝视',
                onChange: e => setName(e.target.value),
              }),
            ),
            h('div', { style: { ...stack, gap: 6 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '核心情绪（点击快捷填入或自填）'),
              h('input', {
                className: 'input-field text-sm', value: mood,
                placeholder: '例如：无语 / 开心 / 嘲讽 / 震惊',
                onChange: e => setMood(e.target.value),
              }),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                PRESET_MOODS.map(preset => h('button', {
                  key: preset, type: 'button',
                  className: mood === preset ? 'btn-primary text-xs' : 'btn-glass text-xs',
                  style: { padding: '3px 9px', ...nowrapBtn },
                  onClick: () => setMood(preset),
                }, preset)),
              ),
            ),
            h('label', { style: { ...stack, gap: 4 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '检索标签（逗号或空格分隔）'),
              h('input', {
                className: 'input-field text-sm', value: tagsText,
                placeholder: '例如：猫猫, 嫌弃, 翻白眼, 沉默',
                onChange: e => setTagsText(e.target.value),
              }),
            ),
            h('label', { style: { ...stack, gap: 4 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '图上配字（图片自带文字，无则留空）'),
              h('input', {
                className: 'input-field text-sm', value: caption,
                placeholder: '例如：你就继续编',
                onChange: e => setCaption(e.target.value),
              }),
            ),
            h('label', { style: { ...stack, gap: 4 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '适用场景（告诉 AI 什么时候发这张图最合适）'),
              h('textarea', {
                className: 'input-field text-sm resize-y', rows: 3, value: scene,
                placeholder: '例如：对方说了离谱的话、冷场或表示无语回怼时使用',
                onChange: e => setScene(e.target.value),
              }),
            ),
            h('label', { style: { ...stack, gap: 4 } },
              h('span', { className: 'text-xs font-medium text-theme-secondary' }, '分类（可选）'),
              h('input', {
                className: 'input-field text-sm', value: category,
                placeholder: '例如：猫猫 / 奶龙 / 程序员',
                onChange: e => setCategory(e.target.value),
              }),
            ),
            error && h('span', { style: errorStyle }, error),
          ),
        ),

        // Footer
        h('div', {
          className: 'border-theme-divider',
          style: { ...row, justifyContent: 'space-between', padding: '12px 18px', borderTopWidth: 1, flexShrink: 0 },
        },
          h('div', { style: row },
            h('button', {
              type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
              disabled: !hasPrev || saving, onClick: () => onNavigate(-1),
            }, '上一张'),
            h('button', {
              type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
              disabled: !hasNext || saving, onClick: () => onNavigate(1),
            }, '下一张'),
          ),
          h('div', { style: row },
            h('button', {
              type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
              disabled: saving, onClick: () => void save(false),
            }, saving ? '保存中…' : '保存'),
            hasNext && h('button', {
              type: 'button', className: 'btn-primary text-sm', style: nowrapBtn,
              disabled: saving, onClick: () => void save(true),
            }, '保存并下一张'),
          ),
        ),
      ),
    ),
    document.body,
  )
}

function StickersLibrary() {
  const ctx = usePluginContext()
  const fileInputRef = useRef(null)
  const [items, setItems] = useState([])
  const [moods, setMoods] = useState([])
  const [total, setTotal] = useState(0)
  const [untaggedCount, setUntaggedCount] = useState(0)
  const [hasAi, setHasAi] = useState(false)
  const [stickersDir, setStickersDir] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [selectedMood, setSelectedMood] = useState('')
  const [untaggedOnly, setUntaggedOnly] = useState(false)
  const [editingId, setEditingId] = useState(null)
  const [dragOver, setDragOver] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (query.trim()) params.set('q', query.trim())
      if (selectedMood) params.set('mood', selectedMood)
      if (untaggedOnly) params.set('untagged', '1')
      const qs = params.toString()
      const data = await ctx.api(`/api/stickers/list${qs ? `?${qs}` : ''}`)
      setItems(Array.isArray(data.items) ? data.items : [])
      setMoods(Array.isArray(data.moods) ? data.moods : [])
      setTotal(Number(data.total) || 0)
      setUntaggedCount(Number(data.untaggedCount) || 0)
      setHasAi(!!data.hasAi)
      setStickersDir(data.stickersDir || '')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [ctx, query, selectedMood, untaggedOnly])

  useEffect(() => {
    const timer = setTimeout(() => { void load() }, 120)
    return () => clearTimeout(timer)
  }, [load])

  const uploadFiles = async (fileList) => {
    const list = [...(fileList || [])].filter(f => f && f.size > 0)
    if (!list.length) return
    setBusy(`正在上传 ${list.length} 张图片…`)
    try {
      const form = new FormData()
      for (const file of list) form.append('files', file, file.name)
      const res = await ctx.api('/api/stickers/upload', { method: 'POST', body: form })
      const addedCount = res.added?.length || 0
      const dupCount = res.duplicates || 0
      const msg = [`成功入库 ${addedCount} 张`]
      if (dupCount) msg.push(`跳过重复 ${dupCount} 张`)
      if (res.errors?.length) msg.push(`失败 ${res.errors.length} 张`)
      ctx.toast(msg.join('，'), res.errors?.length ? 'warning' : 'success')
      await load()
      if (addedCount === 1 && res.added[0]?.id) {
        setEditingId(res.added[0].id)
      }
    } catch (err) {
      ctx.toast(`上传失败：${messageOf(err)}`, 'error')
    } finally {
      setBusy('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const scan = async () => {
    setBusy('正在扫描本地目录…')
    try {
      const res = await ctx.api('/api/stickers/scan', { method: 'POST' })
      ctx.toast(res.added ? `扫描完成，新导入 ${res.added} 张表情包` : '扫描完成，没有发现新图片', 'success')
      await load()
    } catch (err) {
      ctx.toast(`扫描失败：${messageOf(err)}`, 'error')
    } finally {
      setBusy('')
    }
  }

  const batchAiTag = async () => {
    setBusy('正在 AI 批量识别未打标表情（每次最多 10 张）…')
    try {
      const res = await ctx.api('/api/stickers/ai-tag-batch', { method: 'POST', body: { limit: 10 } })
      ctx.toast(`AI 预填完成：${res.tagged} / ${res.attempted} 张`, res.errors?.length ? 'warning' : 'success')
      await load()
    } catch (err) {
      ctx.toast(`AI 批量打标失败：${messageOf(err)}`, 'error')
    } finally {
      setBusy('')
    }
  }

  const editingIdx = editingId ? items.findIndex(item => item.id === editingId) : -1
  const editingItem = editingIdx >= 0 ? items[editingIdx] : null

  const handleSaved = (updated, goNext) => {
    setItems(prev => prev.map(item => (item.id === updated.id ? updated : item)))
    if (goNext && editingIdx >= 0 && editingIdx + 1 < items.length) {
      setEditingId(items[editingIdx + 1].id)
    } else if (!goNext) {
      setEditingId(null)
    }
    void load()
  }

  const handleDeleted = (removedId) => {
    const nextIdx = editingIdx >= 0 && editingIdx + 1 < items.length ? items[editingIdx + 1].id : null
    setEditingId(nextIdx)
    setItems(prev => prev.filter(item => item.id !== removedId))
    void load()
  }

  return h('div', { style: stack },
    // Upload & action bar (supports drag-and-drop)
    h('div', {
      className: 'rounded-xl border border-theme-divider',
      style: {
        padding: '14px 16px',
        borderStyle: dragOver ? 'dashed' : 'solid',
        borderColor: dragOver ? 'var(--accent, #ec4899)' : undefined,
        display: 'grid', gap: 10,
      },
      onDragOver: (e) => { e.preventDefault(); setDragOver(true) },
      onDragLeave: () => setDragOver(false),
      onDrop: (e) => {
        e.preventDefault()
        setDragOver(false)
        void uploadFiles(e.dataTransfer?.files)
      },
    },
      h('div', { style: { ...row, justifyContent: 'space-between' } },
        h('div', { style: row },
          h('input', {
            ref: fileInputRef,
            type: 'file',
            multiple: true,
            accept: 'image/png,image/jpeg,image/gif,image/webp',
            style: { display: 'none' },
            onChange: (e) => void uploadFiles(e.target.files),
          }),
          h('button', {
            type: 'button', className: 'btn-primary text-sm', style: nowrapBtn,
            disabled: !!busy, onClick: () => fileInputRef.current?.click(),
          }, '上传图片 / GIF'),
          h('button', {
            type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
            disabled: !!busy, onClick: scan,
          }, '扫描目录导入'),
          hasAi && untaggedCount > 0 && h('button', {
            type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
            disabled: !!busy, onClick: batchAiTag,
          }, `AI 预填未打标（${untaggedCount}）`),
        ),
        h('span', { className: 'text-theme-muted', style: mutedStyle },
          busy || `共 ${total} 张表情包 · 待打标 ${untaggedCount} 张（支持直接拖入图片上传）`),
      ),
      stickersDir && h('span', { className: 'text-theme-muted', style: mutedStyle },
        `存放目录：${stickersDir}（也可以直接往这里丢图，再点「扫描目录导入」）`),
    ),

    // Search & filter bar
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('input', {
        className: 'input-field text-sm',
        style: { flex: '1 1 220px', minWidth: 0 },
        value: query,
        placeholder: '按名称、情绪、标签、配字或场景筛选…',
        onChange: e => setQuery(e.target.value),
      }),
      h('div', { style: row },
        h('button', {
          type: 'button',
          className: !selectedMood && !untaggedOnly ? 'btn-primary text-xs' : 'btn-glass text-xs',
          style: nowrapBtn,
          onClick: () => { setSelectedMood(''); setUntaggedOnly(false) },
        }, `全部 (${total})`),
        h('button', {
          type: 'button',
          className: untaggedOnly ? 'btn-primary text-xs' : 'btn-glass text-xs',
          style: nowrapBtn,
          onClick: () => { setUntaggedOnly(!untaggedOnly); setSelectedMood('') },
        }, `待打标 (${untaggedCount})`),
        moods.slice(0, 10).map(m => h('button', {
          key: m, type: 'button',
          className: selectedMood === m ? 'btn-primary text-xs' : 'btn-glass text-xs',
          style: nowrapBtn,
          onClick: () => { setSelectedMood(selectedMood === m ? '' : m); setUntaggedOnly(false) },
        }, m)),
      ),
    ),

    error && h('span', { style: errorStyle }, error),

    // Sticker card grid
    loading && !items.length
      ? h('div', { className: 'rounded-xl bg-theme-item text-theme-muted', style: { padding: 32, textAlign: 'center', fontSize: 13 } }, '正在加载表情包库…')
      : !items.length
        ? h('div', { className: 'rounded-xl bg-theme-item text-theme-muted', style: { padding: 36, textAlign: 'center', fontSize: 13 } },
            total === 0
              ? '还没有表情包。点击上方「上传图片 / GIF」、直接把图片拖进来，或让 Harness 帮你收录表情包。'
              : '没有符合当前筛选条件的表情包。')
        : h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
              gap: 12,
            },
          },
            items.map(item => h('div', {
              key: item.id,
              className: 'rounded-xl border border-theme-divider',
              style: {
                display: 'flex', flexDirection: 'column', overflow: 'hidden', cursor: 'pointer',
              },
              onClick: () => setEditingId(item.id),
            },
              h('div', {
                className: 'bg-theme-item',
                style: {
                  position: 'relative', height: 150, display: 'flex',
                  alignItems: 'center', justifyContent: 'center', padding: 8, overflow: 'hidden',
                },
              },
                h('img', {
                  src: ctx.authUrl(`/api/stickers/file/${encodeURIComponent(item.id)}`),
                  alt: item.name || item.id,
                  loading: 'lazy',
                  style: { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 6 },
                }),
                item.mime === 'image/gif' && h('span', {
                  style: {
                    position: 'absolute', top: 6, left: 6, fontSize: 10, fontWeight: 600,
                    padding: '1px 5px', borderRadius: 4, background: 'rgba(0,0,0,0.58)', color: '#fff',
                  },
                }, 'GIF'),
                h('div', { style: { position: 'absolute', top: 6, right: 6 } }, h(TagBadge, { item })),
              ),
              h('div', { style: { padding: '10px 11px', display: 'grid', gap: 6, flex: 1 } },
                h('div', { style: { ...row, justifyContent: 'space-between', flexWrap: 'nowrap' } },
                  h('span', {
                    className: 'text-sm font-medium text-theme',
                    style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
                    title: item.name,
                  }, item.name || '未命名'),
                  item.mood && h('span', {
                    className: 'text-xs text-theme-secondary bg-theme-item rounded-full',
                    style: { padding: '1px 7px', whiteSpace: 'nowrap', flexShrink: 0 },
                  }, item.mood),
                ),
                item.tags?.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
                  item.tags.slice(0, 4).map(tag => h('span', {
                    key: tag,
                    className: 'text-xs text-theme-muted bg-theme-item',
                    style: { padding: '1px 6px', borderRadius: 6 },
                  }, `#${tag}`)),
                  item.tags.length > 4 && h('span', { className: 'text-xs text-theme-muted' }, `+${item.tags.length - 4}`),
                ),
                (item.caption || item.scene) && h('span', {
                  className: 'text-theme-muted',
                  style: {
                    fontSize: 11, lineHeight: 1.4,
                    display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                  },
                }, item.caption ? `「${item.caption}」${item.scene ? ` · ${item.scene}` : ''}` : item.scene),
                isUntagged(item) && h('span', { className: 'text-theme-muted', style: { fontSize: 11 } }, '点击卡片人工打标'),
              ),
            )),
          ),

    editingItem && h(TagDialog, {
      key: editingItem.id,
      item: editingItem,
      hasAi,
      hasPrev: editingIdx > 0,
      hasNext: editingIdx >= 0 && editingIdx + 1 < items.length,
      onClose: () => setEditingId(null),
      onSaved: handleSaved,
      onDeleted: handleDeleted,
      onNavigate: (delta) => {
        const next = items[editingIdx + delta]
        if (next) setEditingId(next.id)
      },
    }),
  )
}

function StickersPage() {
  const [tab, setTab] = useState('library')
  return h('div', { style: { ...stack, gap: 16 } },
    h('div', { style: row },
      h('button', {
        type: 'button',
        className: tab === 'library' ? 'btn-primary text-sm' : 'btn-glass text-sm',
        style: nowrapBtn,
        onClick: () => setTab('library'),
      }, '表情包库与人工打标'),
      h('button', {
        type: 'button',
        className: tab === 'settings' ? 'btn-primary text-sm' : 'btn-glass text-sm',
        style: nowrapBtn,
        onClick: () => setTab('settings'),
      }, '插件设置'),
    ),
    tab === 'library' ? h(StickersLibrary) : h(SchemaSettings),
  )
}

export default function apply(ctx) {
  ctx.page({ id: 'stickers', title: '表情包库', icon: 'smile', component: StickersPage, settings: true })
}
