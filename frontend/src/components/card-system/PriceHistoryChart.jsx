import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { useSettings } from '../../contexts/SettingsContext'
import { buildPriceHistory, historyPriceField } from '../../utils/priceHistory'

export default function PriceHistoryChart({ history, variant }) {
  const { t, formatPrice, pricePrimary, pricePrimaryField } = useSettings()
  const { rows, series } = buildPriceHistory(history, { variant, priceField: pricePrimaryField })
  const cardmarketPrice = historyPriceField(pricePrimaryField) === pricePrimaryField
    ? t(`prices.${pricePrimary}`)
    : t('prices.avg')
  const labels = Object.fromEntries(series.map(({ key, label, finish }) => [
    key,
    [label, key === 'cardmarket' ? cardmarketPrice : finish].filter(Boolean).join(' · '),
  ]))
  const standardFinishOnly = variant === 'Reverse Holo' && series.some(({ key }) => key === 'cardmarket')

  return (
    <div className="bg-bg-card rounded-xl p-3 space-y-2" data-price-history>
      <p className="text-xs text-text-muted font-medium uppercase tracking-wide">
        {t('prices.history')}
      </p>
      {series.length === 0 ? (
        <p className="text-xs text-text-muted">{t('prices.noHistory')}</p>
      ) : (
        <>
          <div className="h-[140px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <defs>
                  {series.map(({ key, color }) => (
                    <linearGradient key={key} id={`priceGrad-${key}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={color} stopOpacity={series.length > 1 ? 0.12 : 0.3} />
                      <stop offset="100%" stopColor={color} stopOpacity={0} />
                    </linearGradient>
                  ))}
                </defs>
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 10, fill: '#606078' }}
                  tickFormatter={date => { try { return new Date(date).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }) } catch { return '' } }}
                  axisLine={false}
                  tickLine={false}
                  minTickGap={30}
                />
                <YAxis
                  tick={{ fontSize: 10, fill: '#606078' }}
                  tickFormatter={value => { try { return formatPrice(Number(value)) } catch { return '' } }}
                  axisLine={false}
                  tickLine={false}
                  width={40}
                  domain={['auto', 'auto']}
                />
                <Tooltip
                  contentStyle={{
                    background: 'rgba(20,20,34,0.95)',
                    border: '1px solid rgba(255,255,255,0.1)',
                    borderRadius: '0.75rem',
                    fontSize: '0.75rem',
                  }}
                  labelFormatter={date => new Date(date).toLocaleDateString('de-DE', { day: '2-digit', month: 'short', year: 'numeric' })}
                  formatter={(value, name) => { try { return [formatPrice(Number(value)), name] } catch { return ['', ''] } }}
                />
                {series.map(({ key, color, points }) => (
                  <Area
                    key={key}
                    type="monotone"
                    dataKey={key}
                    name={labels[key]}
                    stroke={color}
                    fill={`url(#priceGrad-${key})`}
                    strokeWidth={2}
                    connectNulls
                    // A single recorded day has no line to draw.
                    dot={points === 1 ? { r: 3, fill: color, stroke: 'none' } : false}
                    activeDot={{ r: 3, fill: color, stroke: 'none' }}
                  />
                ))}
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <ul className="space-y-1 text-xs">
            {series.map(({ key, color, change }) => (
              <li key={key} className="flex flex-wrap items-center gap-x-2">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
                <span className="text-text-secondary">{labels[key]}</span>
                {change != null && (
                  <span className={`font-semibold ${change >= 0 ? 'text-green' : 'text-brand-red'}`}>
                    {change >= 0 ? '↑' : '↓'} {Math.abs(change).toFixed(1)}% {t('prices.sinceTracking')}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {standardFinishOnly && <p className="text-[10px] text-text-muted">{t('prices.historyStandardFinish')}</p>}
        </>
      )}
    </div>
  )
}
