const round2 = (value: number) => Math.round(value * 100) / 100

export function allocateShippingCost<T extends { id: string; lineTotal: number }>(
  items: readonly T[],
  shippingTotal: number,
): Map<string, number> {
  const allocation = new Map<string, number>()
  if (items.length === 0) return allocation

  const weight = items.reduce((sum, item) => sum + item.lineTotal, 0)
  let allocated = 0

  items.forEach((item, index) => {
    const isLast = index === items.length - 1
    const share = isLast
      ? round2(shippingTotal - allocated)
      : round2(weight > 0 ? (shippingTotal * item.lineTotal) / weight : shippingTotal / items.length)
    allocation.set(item.id, share)
    allocated = round2(allocated + share)
  })

  return allocation
}
