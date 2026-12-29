/**
 * The body of a confirmation: an optional lead sentence, one row per count or
 * place, then one line per consequence. Falsy rows and notes are left out, so
 * callers can write them conditionally. A line break in `message` ends the lead
 * sentence: the lines after it are consequences too.
 */
export default function ConfirmDetails({ message = '', details = [], notes = [] }) {
  const [lead, ...rest] = message.split('\n')
  const rows = details.filter(Boolean)
  const lines = [...rest, ...notes].filter(Boolean)
  return (
    <div className="min-w-0 flex-1 space-y-3 text-sm leading-relaxed text-text-secondary">
      {lead && <p className="break-words">{lead}</p>}
      {rows.length > 0 && (
        <dl className="divide-y divide-border rounded-xl border border-border px-3">
          {rows.map(({ label, value }, index) => (
            <div key={index} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
              <dt className="min-w-0 break-words">{label}</dt>
              <dd className="shrink-0 font-semibold tabular-nums text-text-primary">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {lines.length > 0 && (
        <ul className="list-disc space-y-1 pl-4">
          {lines.map(line => <li key={line}>{line}</li>)}
        </ul>
      )}
    </div>
  )
}
