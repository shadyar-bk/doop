import { useState } from 'react'
import type { ElementComment } from '../../shared/types'
import type { Recipient } from '../../shared/commentInbox'
import { api } from '../lib/api'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { Input } from './ui/input'
import { SelectField } from './ui/property-field'
import { Button } from './ui/button'

function label(r: Recipient) {
  return `${r.kind} · ${r.label} · ${r.id.slice(0, 6)}`
}

export function CommentInbox({ comment, canAssign }: { comment: ElementComment; canAssign: boolean }) {
  const t = useT()
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.inboxChoices>>>()
  const [selected, setSelected] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const inbox = comment.inbox
  const status =
    inbox?.state === 'answered'
      ? t('stage.inboxAnswered')
      : inbox?.state === 'claimed'
        ? t('stage.inboxClaimed')
        : inbox
          ? t('stage.inboxWaiting')
          : t('stage.inboxUnassigned')
  async function request(recipient?: string | null) {
    setBusy(true)
    setFailed(false)
    try {
      if (recipient === undefined) {
        const result = await api.inboxChoices(comment.id)
        setQuery('')
        setSelected(result.choices.length === 1 ? result.choices[0]!.id : '')
        setPreview(result)
      } else if (preview) {
        const updated = await api.assignComment(comment.id, preview.version, recipient)
        if (useStore.getState().canvas?.id === updated.canvasId) useStore.getState().upsertComment(updated)
        setPreview(undefined)
      }
    } catch {
      setFailed(true)
      setPreview(undefined)
    } finally {
      setBusy(false)
    }
  }
  const choices = preview?.choices.filter((r) => label(r).toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return (
    <div className="mt-1 space-y-1 text-caption text-ink-soft">
      <p role="status" className="break-words">
        {status}
        {inbox && ' · ' + label(inbox.recipient)}
      </p>
      {canAssign && inbox?.state !== 'answered' && (
        <>
          {failed && <p role="alert">{t('stage.inboxError')}</p>}
          {!preview ? (
            <Button className="ml-auto flex" variant="ghost" size="pill" disabled={busy} onClick={() => void request()}>
              {inbox ? t('stage.inboxChange') : t('stage.inboxChoose')}
            </Button>
          ) : (
            <>
              {preview.choices.length > 6 && (
                <Input
                  inputSize="sm"
                  className="w-full rounded-control border border-line px-1"
                  aria-label={t('stage.inboxSearch')}
                  placeholder={t('stage.inboxSearch')}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setSelected('')
                  }}
                />
              )}
              {choices.length ? (
                <SelectField<string>
                  className="w-full"
                  label={t('stage.inboxChoose')}
                  placeholder={t('stage.inboxChoose')}
                  value={selected || null}
                  disabled={busy}
                  onChange={setSelected}
                  options={choices.map((r) => ({ value: r.id, label: label(r) }))}
                />
              ) : (
                <p>{t('stage.inboxEmpty')}</p>
              )}
              {selected && (
                <p className="break-words">
                  {label(choices.find((r) => r.id === selected)!)} · {t('stage.inboxCheck')}
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-1">
                {inbox && (
                  <Button variant="ghost" size="pill" disabled={busy} onClick={() => void request(null)}>
                    {t('stage.inboxRemove')}
                  </Button>
                )}
                <Button variant="ghost" size="pill" disabled={busy} onClick={() => setPreview(undefined)}>
                  {t('common.cancel')}
                </Button>
                <Button variant="solid" size="pill" disabled={busy || !selected} onClick={() => void request(selected)}>
                  {t('stage.inboxConfirm')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
