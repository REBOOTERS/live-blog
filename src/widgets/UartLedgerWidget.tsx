import { useEffect, useMemo, useRef, useState } from 'react'
import { prepareCanvas, palette, type CanvasPalette } from '../lib/canvas'
import { useTheme } from '../lib/theme'
import type { WidgetDefinition } from './registry'

/**
 * 教学账本，不是某一颗芯片的数据手册。
 * 8N1：起始 1 + 数据 8 + 停止 1 = 10 位，无校验，低位先发。空闲为高，起始为低。
 * 接收方用自己的波特率，在半位、一位半、两位半……采样。
 * 起始位采样必须仍是低，否则丢掉这一字节。
 * 搬运时间 = 字节数 × 10 / 波特率。2 GB 按 2×10^9 字节，照片按 3×10^6 字节。
 */

const W = 640

function canvasHeight(mode: UartMode): number {
  if (mode === 'boot') return 420
  if (mode === 'haul') return 340
  return 320
}

export const BAUD_STOPS = [9600, 38400, 115200, 921600] as const

export type UartMode = 'frame' | 'boot' | 'haul'
export type HaulKind = 'log' | 'photo' | 'image'

interface UartProps {
  mode: UartMode
  /** 发送波特率，会吸到 BAUD_STOPS */
  txBaud: number
  /** 接收波特率，会吸到 BAUD_STOPS */
  rxBaud: number
  /** 0–255，默认 0x41 */
  byte: number
  /** 0 引导，1 内核，2 adbd，3 panic */
  stage: number
  /** 搬运用的波特率 */
  haulBaud: number
  haul: HaulKind
}

const MODES: { id: UartMode; label: string }[] = [
  { id: 'frame', label: '帧' },
  { id: 'boot', label: '开机' },
  { id: 'haul', label: '搬运' },
]

const HAULS: { id: HaulKind; label: string; bytes: number }[] = [
  { id: 'log', label: '日志', bytes: 64 },
  { id: 'photo', label: '照片', bytes: 3_000_000 },
  { id: 'image', label: '镜像', bytes: 2_000_000_000 },
]

const STAGES = [
  {
    name: '引导',
    headline: '引导程序。串口上已经有提示符。adb 0 台。',
    uart: '提示符在',
    adb: 'adb 0 台',
    note: 'fastboot 不是 adb',
  },
  {
    name: '内核',
    headline: '内核打印。串口在打 printk。adb 还是 0 台。',
    uart: 'printk 在',
    adb: 'adb 0 台',
    note: 'USB 未就绪',
  },
  {
    name: 'adbd',
    headline: 'adbd 起来了。adb 1 台。logcat 读的不是这三根线。',
    uart: '串口还在',
    adb: 'adb 1 台',
    note: 'logcat 在 logd',
  },
  {
    name: 'panic',
    headline: '内核 panic。串口还在打调用栈。adb 这台掉了。',
    uart: '调用栈在',
    adb: 'adb 掉了',
    note: 'console 还在',
  },
] as const

export function clampMode(mode: string): UartMode {
  if (mode === 'boot' || mode === 'haul' || mode === 'frame') return mode
  return 'frame'
}

export function snapBaud(n: number): number {
  const x = Number(n)
  if (!Number.isFinite(x)) return 115200
  let best: number = BAUD_STOPS[2]
  let dist = Infinity
  for (const baud of BAUD_STOPS) {
    const d = Math.abs(baud - x)
    if (d < dist) {
      best = baud
      dist = d
    }
  }
  return best
}

export function clampByte(n: number): number {
  const x = Math.round(Number(n))
  if (!Number.isFinite(x)) return 0x41
  return Math.max(0, Math.min(255, x))
}

export function clampStage(n: number): number {
  const x = Math.round(Number(n))
  if (!Number.isFinite(x)) return 0
  return Math.max(0, Math.min(STAGES.length - 1, x))
}

export function clampHaul(haul: string): HaulKind {
  if (haul === 'photo' || haul === 'image' || haul === 'log') return haul
  return 'log'
}

export function hexByte(n: number): string {
  return `0x${clampByte(n).toString(16).toUpperCase().padStart(2, '0')}`
}

/** 线上第 index 位。0 起始，1–8 数据低位先，9 停止。帧外是空闲高。 */
export function lineBit(byte: number, index: number): number {
  if (index < 0 || index > 9) return 1
  if (index === 0) return 0
  if (index === 9) return 1
  return (clampByte(byte) >> (index - 1)) & 1
}

export interface FrameRead {
  tx: number
  rx: number
  startOk: boolean
  stopOk: boolean
  value: number | null
}

/** halfSteps 是接收位时间的一半。采样时刻 = halfSteps / (2 × rx)。 */
export function senderIndexAt(tx: number, rx: number, halfSteps: number): number {
  return Math.floor((halfSteps * tx) / (2 * rx))
}

export function readFrame(txBaud: number, rxBaud: number, byte: number): FrameRead {
  const tx = snapBaud(txBaud)
  const rx = snapBaud(rxBaud)
  const startAt = senderIndexAt(tx, rx, 1)
  if (lineBit(byte, startAt) !== 0) {
    return { tx, rx, startOk: false, stopOk: false, value: null }
  }
  let value = 0
  for (let bit = 0; bit < 8; bit++) {
    const at = senderIndexAt(tx, rx, 3 + 2 * bit)
    value |= lineBit(byte, at) << bit
  }
  const stopOk = lineBit(byte, senderIndexAt(tx, rx, 19)) === 1
  return { tx, rx, startOk: true, stopOk, value }
}

export function byteTenthsUs(baud: number): number {
  return Math.round(1e8 / snapBaud(baud))
}

export function byteTimeLabel(baud: number): string {
  const tenths = byteTenthsUs(baud)
  if (tenths < 10000) return `${(tenths / 10).toFixed(1)} μs`
  const msThousandths = Math.round(tenths / 10)
  return `${(msThousandths / 1000).toFixed(3)} ms`
}

export function frameHeadline(txBaud: number, rxBaud: number, byte: number): string {
  const read = readFrame(txBaud, rxBaud, byte)
  const hex = hexByte(byte)
  if (!read.startOk) {
    return `发送 ${read.tx}，接收 ${read.rx}。起始位中间已经是高电平，${hex} 被丢掉。`
  }
  const time = byteTimeLabel(read.tx)
  if (read.value === clampByte(byte) && read.stopOk) {
    return `发送 ${read.tx}，接收 ${read.rx}。${hex} 占 10 位、${time}。收进来还是 ${hex}。`
  }
  if (!read.stopOk) {
    return `发送 ${read.tx}，接收 ${read.rx}。停位采到了低电平，${hex} 帧错误。`
  }
  return `发送 ${read.tx}，接收 ${read.rx}。线上是 ${hex}，收进来变成 ${hexByte(read.value ?? 0)}。`
}

export function haulBytes(haul: string): number {
  return HAULS.find((item) => item.id === clampHaul(haul))?.bytes ?? 64
}

export function haulName(haul: string): string {
  if (clampHaul(haul) === 'photo') return '3 MB 照片'
  if (clampHaul(haul) === 'image') return '2 GB 镜像'
  return '64 字节日志'
}

export function haulMs(bytes: number, baud: number): number {
  return (bytes * 10000) / snapBaud(baud)
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${(Math.round(ms * 10) / 10).toFixed(1)} ms`
  const seconds = ms / 1000
  if (seconds < 90) return `${(Math.round(seconds * 10) / 10).toFixed(1)} 秒`
  const minutes = seconds / 60
  if (minutes < 90) return `${(Math.round(minutes * 10) / 10).toFixed(1)} 分钟`
  const hours = seconds / 3600
  if (hours < 72) return `${(Math.round(hours * 10) / 10).toFixed(1)} 小时`
  const days = seconds / 86400
  return `${(Math.round(days * 10) / 10).toFixed(1)} 天`
}

export function haulHeadline(baud: number, haul: string): string {
  const rate = snapBaud(baud)
  const ms = haulMs(haulBytes(haul), rate)
  return `${rate} 搬 ${haulName(haul)}要 ${fmtDuration(ms)}。每秒 ${rate / 10} 字节。`
}

export function bootHeadline(stage: number): string {
  return STAGES[clampStage(stage)].headline
}

function headline(props: UartProps): string {
  if (props.mode === 'boot') return bootHeadline(props.stage)
  if (props.mode === 'haul') return haulHeadline(props.haulBaud, props.haul)
  return frameHeadline(props.txBaud, props.rxBaud, props.byte)
}

function detail(props: UartProps): string {
  if (props.mode === 'boot') {
    return '引导程序的控制台不经过 USB。内核的 printk 走 console= 指定的那条 UART。adbd 是 init 拉起的用户空间进程，logcat 读的是 logd 的缓冲区。panic 之后这条 adb 会话没有了，串口上的字还在，前提是 console 配在这根线上。'
  }
  if (props.mode === 'haul') {
    const bytes = haulBytes(props.haul)
    return `时间 = 字节 × 10 / 波特率。8N1 每个字节 10 位。日志 64 字节，照片按 3×10^6 字节，镜像按 2×10^9 字节。这一档是 ${bytes} 字节。adb 不走这个除法，它要等 USB 和 adbd。`
  }
  const read = readFrame(props.txBaud, props.rxBaud, props.byte)
  const letter = clampByte(props.byte) === 0x41 ? '0x41 是字母 A。' : ''
  return `8N1 一共 10 位。空闲为高，起始为低，8 位数据低位先发，停止为高。接收方在自己的 0.5、1.5、…、9.5 个位时间采样。${letter}这一档起始检查 ${read.startOk ? '通过' : '没通过'}。`
}

function chips(props: UartProps): string[] {
  if (props.mode === 'boot') {
    const stage = STAGES[clampStage(props.stage)]
    return [stage.uart, stage.adb, stage.note]
  }
  if (props.mode === 'haul') {
    const rate = snapBaud(props.haulBaud)
    return [`每秒 ${rate / 10} 字节`, haulName(props.haul), '8N1']
  }
  const read = readFrame(props.txBaud, props.rxBaud, props.byte)
  const got = !read.startOk ? '丢掉' : read.stopOk ? hexByte(read.value ?? 0) : '帧错误'
  return [hexByte(props.byte), `收 ${got}`, `${read.tx} / ${read.rx}`]
}

function UartLedger({ props }: { props: UartProps }) {
  const theme = useTheme()
  const [mode, setMode] = useState<UartMode>(clampMode(props.mode))
  const [txBaud, setTxBaud] = useState(snapBaud(props.txBaud))
  const [rxBaud, setRxBaud] = useState(snapBaud(props.rxBaud))
  const [byte, setByte] = useState(clampByte(props.byte))
  const [stage, setStage] = useState(clampStage(props.stage))
  const [haulBaud, setHaulBaud] = useState(snapBaud(props.haulBaud))
  const [haul, setHaul] = useState<HaulKind>(clampHaul(props.haul))

  useEffect(() => setMode(clampMode(props.mode)), [props.mode])
  useEffect(() => setTxBaud(snapBaud(props.txBaud)), [props.txBaud])
  useEffect(() => setRxBaud(snapBaud(props.rxBaud)), [props.rxBaud])
  useEffect(() => setByte(clampByte(props.byte)), [props.byte])
  useEffect(() => setStage(clampStage(props.stage)), [props.stage])
  useEffect(() => setHaulBaud(snapBaud(props.haulBaud)), [props.haulBaud])
  useEffect(() => setHaul(clampHaul(props.haul)), [props.haul])

  const view = useMemo<UartProps>(
    () => ({ mode, txBaud, rxBaud, byte, stage, haulBaud, haul }),
    [mode, txBaud, rxBaud, byte, stage, haulBaud, haul],
  )

  return (
    <div className="lb-surface">
      <p className="t-strong text-sm">{headline(view)}</p>
      <UartCanvas theme={theme} view={view} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <div className="t-panel inline-flex flex-wrap rounded-lg p-0.5">
          {MODES.map((item) => (
            <button
              key={item.id}
              onClick={() => setMode(item.id)}
              className={`rounded-[6px] px-2.5 py-1 text-xs font-medium transition-colors ${
                mode === item.id ? 't-btn-primary' : 't-muted'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        {mode === 'haul' && (
          <div className="t-panel inline-flex flex-wrap rounded-lg p-0.5">
            {HAULS.map((item) => (
              <button
                key={item.id}
                onClick={() => setHaul(item.id)}
                className={`rounded-[6px] px-2.5 py-1 text-xs font-medium transition-colors ${
                  haul === item.id ? 't-btn-primary' : 't-muted'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="mt-3 space-y-2">
        {mode === 'frame' ? (
          <>
            <BaudSlider label="发送" value={txBaud} onChange={setTxBaud} />
            <BaudSlider label="接收" value={rxBaud} onChange={setRxBaud} />
            <Slider
              label="字节"
              value={byte}
              min={0}
              max={255}
              step={1}
              text={hexByte(byte)}
              onChange={(n) => setByte(clampByte(n))}
            />
          </>
        ) : null}
        {mode === 'boot' ? (
          <Slider
            label="阶段"
            value={stage}
            min={0}
            max={3}
            step={1}
            text={STAGES[stage].name}
            onChange={(n) => setStage(clampStage(n))}
          />
        ) : null}
        {mode === 'haul' ? (
          <BaudSlider label="波特" value={haulBaud} onChange={setHaulBaud} />
        ) : null}
      </div>
      <div className="mt-3 flex flex-wrap gap-2 font-mono text-[11px] tabular-nums">
        {chips(view).map((item) => (
          <span key={item} className="t-panel rounded-full px-3 py-1">
            {item}
          </span>
        ))}
      </div>
      <p className="t-faint mt-2 text-xs leading-5">{detail(view)}</p>
    </div>
  )
}

function baudIndex(baud: number): number {
  const snapped = snapBaud(baud)
  return Math.max(0, BAUD_STOPS.indexOf(snapped as (typeof BAUD_STOPS)[number]))
}

function BaudSlider({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <Slider
      label={label}
      value={baudIndex(value)}
      min={0}
      max={BAUD_STOPS.length - 1}
      step={1}
      text={`${snapBaud(value)}`}
      onChange={(n) => onChange(BAUD_STOPS[Math.max(0, Math.min(BAUD_STOPS.length - 1, Math.round(n)))])}
    />
  )
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  text,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  text: string
  onChange: (n: number) => void
}) {
  return (
    <label className="t-muted flex items-center gap-2 text-xs">
      <span className="w-10 shrink-0">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="flex-1"
      />
      <span className="t-strong w-16 text-right font-mono tabular-nums">{text}</span>
    </label>
  )
}

function UartCanvas({ theme, view }: { theme: string; view: UartProps }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const height = canvasHeight(view.mode)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = prepareCanvas(canvas, W, height)
    if (!ctx) return
    const P = palette()
    ctx.clearRect(0, 0, W, height)
    ctx.fillStyle = P.bg
    ctx.fillRect(0, 0, W, height)
    if (view.mode === 'boot') drawBoot(ctx, P, clampStage(view.stage))
    else if (view.mode === 'haul') drawHaul(ctx, P, snapBaud(view.haulBaud), clampHaul(view.haul))
    else drawFrame(ctx, P, snapBaud(view.txBaud), snapBaud(view.rxBaud), clampByte(view.byte))
  }, [theme, view, height])

  return (
    <canvas
      ref={canvasRef}
      className="mt-3 touch-none"
      style={{ width: '100%', aspectRatio: `${W} / ${height}`, borderRadius: 8, touchAction: 'none' }}
    />
  )
}

function rgba(hex: string, alpha: number): string {
  const n = parseInt(hex.replace('#', ''), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
}

function drawFrame(ctx: CanvasRenderingContext2D, P: CanvasPalette, tx: number, rx: number, byte: number) {
  const x0 = 28
  const cell = 58
  const yHigh = 78
  const yLow = 188
  const read = readFrame(tx, rx, byte)

  ctx.font = '12px ui-sans-serif, system-ui, sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = P.faint
  ctx.fillText('高 = 1', x0, 36)
  ctx.fillText('低 = 0', x0 + 70, 36)
  ctx.textAlign = 'right'
  ctx.fillText(read.startOk ? `收到 ${hexByte(read.value ?? 0)}` : '起始位失败', x0 + cell * 10, 36)

  ctx.beginPath()
  ctx.moveTo(x0, yHigh)
  for (let i = 0; i < 10; i++) {
    const y = lineBit(byte, i) ? yHigh : yLow
    const prev = i === 0 ? yHigh : lineBit(byte, i - 1) ? yHigh : yLow
    ctx.lineTo(x0 + i * cell, prev)
    ctx.lineTo(x0 + i * cell, y)
    ctx.lineTo(x0 + (i + 1) * cell, y)
  }
  ctx.strokeStyle = P.text
  ctx.lineWidth = 2
  ctx.stroke()

  const names = ['起', 'D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', '停']
  ctx.font = '12px ui-monospace, monospace'
  ctx.textAlign = 'center'
  for (let i = 0; i < 10; i++) {
    const mid = x0 + (i + 0.5) * cell
    ctx.fillStyle = lineBit(byte, i) ? P.muted : P.accent
    ctx.fillText(String(lineBit(byte, i)), mid, (yHigh + yLow) / 2)
    ctx.fillStyle = P.faint
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif'
    ctx.fillText(names[i], mid, yLow + 28)
    ctx.font = '12px ui-monospace, monospace'
  }

  const samples = read.startOk ? [1, 3, 5, 7, 9, 11, 13, 15, 17, 19] : [1]
  samples.forEach((half) => {
    const frac = (half * tx) / (20 * rx)
    if (frac < 0 || frac > 1) return
    const x = x0 + frac * cell * 10
    const at = senderIndexAt(tx, rx, half)
    const bit = lineBit(byte, at)
    const y = bit ? yHigh : yLow
    ctx.beginPath()
    ctx.arc(x, y, 5, 0, Math.PI * 2)
    ctx.fillStyle = read.startOk ? P.warn : P.danger
    ctx.fill()
  })

  ctx.textAlign = 'left'
  ctx.font = '13px ui-sans-serif, system-ui, sans-serif'
  ctx.fillStyle = P.muted
  const outside = samples.some((half) => (half * tx) / (20 * rx) > 1)
  const caption = !read.startOk
    ? '红点是起始位检查，它落在高电平上，后面的位不再读。'
    : outside
      ? '接收方更慢，有的采样点落到这一帧后面，图上不再画。'
      : '圆点是接收方的采样。起始位那个点必须落在低电平上。'
  ctx.fillText(caption, x0, 268)
}

function drawBoot(ctx: CanvasRenderingContext2D, P: CanvasPalette, stage: number) {
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.font = '12px ui-sans-serif, system-ui, sans-serif'
  ctx.fillStyle = P.faint
  ctx.fillText('阶段', 28, 28)
  ctx.fillText('串口', 220, 28)
  ctx.fillText('adb', 430, 28)

  STAGES.forEach((item, index) => {
    const y = 52 + index * 86
    const on = index === stage
    ctx.beginPath()
    ctx.roundRect(20, y, 600, 74, 12)
    ctx.fillStyle = on ? rgba(index === 3 ? P.danger : P.accent, 0.12) : P.bg2
    ctx.fill()
    if (on) {
      ctx.lineWidth = 1.5
      ctx.strokeStyle = index === 3 ? P.danger : P.accent
      ctx.stroke()
    }
    ctx.font = '16px ui-sans-serif, system-ui, sans-serif'
    ctx.fillStyle = P.text
    ctx.fillText(item.name, 36, y + 28)
    ctx.font = '12px ui-sans-serif, system-ui, sans-serif'
    ctx.fillStyle = P.muted
    ctx.fillText(item.note, 36, y + 52)
    ctx.font = '14px ui-sans-serif, system-ui, sans-serif'
    ctx.fillStyle = on ? P.text : P.muted
    ctx.fillText(item.uart, 220, y + 37)
    ctx.fillStyle = item.adb.includes('1') ? P.good : index === 3 && on ? P.danger : P.muted
    ctx.fillText(item.adb, 430, y + 37)
  })
}

function drawHaul(ctx: CanvasRenderingContext2D, P: CanvasPalette, baud: number, haul: HaulKind) {
  const ms = haulMs(haulBytes(haul), baud)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = P.faint
  ctx.font = '13px ui-sans-serif, system-ui, sans-serif'
  ctx.fillText(`${baud} · 8N1 · ${haulName(haul)}`, 320, 70)
  ctx.fillStyle = P.text
  ctx.font = '42px ui-monospace, monospace'
  ctx.fillText(fmtDuration(ms), 320, 150)
  ctx.fillStyle = P.muted
  ctx.font = '16px ui-sans-serif, system-ui, sans-serif'
  ctx.fillText(`每秒 ${baud / 10} 字节`, 320, 210)
  ctx.font = '13px ui-sans-serif, system-ui, sans-serif'
  ctx.fillStyle = P.faint
  ctx.fillText('这条线只搬字节。adb 走 USB，不在这个除法里。', 320, 280)
}

export const UartLedgerWidget: WidgetDefinition<UartProps> = {
  type: 'uart-ledger',
  label: '串口账本',
  description: '8N1 每个字节 10 位。两边波特率不一致就采错位。引导阶段 adb 还是 0 台。115200 搬 2 GB 要 48.2 小时。',
  icon: '⌁',
  defaultProps: {
    mode: 'frame',
    txBaud: 115200,
    rxBaud: 115200,
    byte: 0x41,
    stage: 0,
    haulBaud: 115200,
    haul: 'log',
  },
  configSchema: [
    {
      key: 'mode',
      label: '模式',
      type: 'select',
      options: MODES.map((item) => ({ value: item.id, label: item.label })),
    },
    { key: 'txBaud', label: '发送', type: 'range', min: 9600, max: 921600, step: 1 },
    { key: 'rxBaud', label: '接收', type: 'range', min: 9600, max: 921600, step: 1 },
    { key: 'byte', label: '字节', type: 'range', min: 0, max: 255, step: 1 },
    { key: 'stage', label: '阶段', type: 'range', min: 0, max: 3, step: 1 },
    { key: 'haulBaud', label: '搬运波特', type: 'range', min: 9600, max: 921600, step: 1 },
    {
      key: 'haul',
      label: '货物',
      type: 'select',
      options: HAULS.map((item) => ({ value: item.id, label: item.label })),
    },
  ],
  Component: UartLedger,
}
