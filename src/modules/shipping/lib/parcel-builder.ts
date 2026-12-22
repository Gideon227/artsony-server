import { BOX_PADDING_CM, BUCKET_STEP_CM, MIN_PACKAGING_KG, PACKAGING_KG_PER_M2 } from '../shipping.constants'
import type { ItemDimensions } from './dimensions'

export interface ParcelLine {
  artworkId: string
  title: string
  quantity: number
  unitPrice: number
  hsCode: string
  dimensions: ItemDimensions
}

export interface ParcelItem {
  name: string
  description: string
  type: 'parcel'
  currency: string
  value: number
  quantity: 1
  weight: number
  hs_code: string
}

export interface BuiltParcel {
  lines: ParcelLine[]
  box: { lengthCm: number; widthCm: number; heightCm: number }
  bucketKey: string
  packagingWeightKg: number
  totalWeightKg: number
  declaredValue: number
  items: ParcelItem[]
}

const round2 = (value: number) => Math.round(value * 100) / 100
const roundUpToStep = (value: number) => Math.ceil(value / BUCKET_STEP_CM) * BUCKET_STEP_CM

export function bucketKeyFor(box: { lengthCm: number; widthCm: number; heightCm: number }): string {
  return `box-${box.lengthCm}x${box.widthCm}x${box.heightCm}`
}

function packagingWeightFor(box: { lengthCm: number; widthCm: number; heightCm: number }): number {
  const { lengthCm, widthCm, heightCm } = box
  const surfaceM2 = (2 * (lengthCm * widthCm + lengthCm * heightCm + widthCm * heightCm)) / 10_000
  return Math.max(MIN_PACKAGING_KG, round2(surfaceM2 * PACKAGING_KG_PER_M2))
}

export function buildParcel(lines: readonly ParcelLine[], currency: string): BuiltParcel {
  if (lines.length === 0) throw new Error('Cannot build a parcel without items')

  let maxLength = 0
  let maxWidth = 0
  let stackedHeight = 0
  let itemsWeight = 0

  for (const line of lines) {
    const { lengthCm, widthCm, heightCm, weightKg } = line.dimensions
    maxLength = Math.max(maxLength, lengthCm, widthCm)
    maxWidth = Math.max(maxWidth, Math.min(lengthCm, widthCm))
    stackedHeight += heightCm * line.quantity
    itemsWeight += weightKg * line.quantity
  }

  const box = {
    lengthCm: roundUpToStep(maxLength + BOX_PADDING_CM),
    widthCm: roundUpToStep(maxWidth + BOX_PADDING_CM),
    heightCm: roundUpToStep(stackedHeight + BOX_PADDING_CM),
  }
  const packagingWeightKg = packagingWeightFor(box)

  const items = lines.map<ParcelItem>((line) => {
    const suffix = line.quantity > 1 ? ` x${line.quantity}` : ''
    return {
      name: `${line.title.slice(0, 90)}${suffix}`,
      description: `Original artwork: ${line.title.slice(0, 120)}`,
      type: 'parcel',
      currency,
      value: round2(line.unitPrice * line.quantity),
      quantity: 1,
      weight: round2(line.dimensions.weightKg * line.quantity),
      hs_code: line.hsCode,
    }
  })

  return {
    lines: [...lines],
    box,
    bucketKey: bucketKeyFor(box),
    packagingWeightKg,
    totalWeightKg: round2(itemsWeight + packagingWeightKg),
    declaredValue: round2(items.reduce((sum, item) => sum + item.value, 0)),
    items,
  }
}
