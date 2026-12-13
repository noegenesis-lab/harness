export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

export function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  return value
}

export function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  return value
}

export function asOptionalNonNegativeNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number`)
  }
  return value
}

export function asOptionalPositiveNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`)
  }
  return value
}

export function asStringArray(value: unknown, label: string, minLength = 0): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error(`${label} must be an array of at least ${minLength} strings`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    out.push(asNonEmptyString(value[i], `${label}[${i}]`))
  }
  return out
}

export function asAnyStringArray(value: unknown, label: string, minLength = 0): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error(`${label} must be an array of at least ${minLength} strings`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      throw new Error(`${label}[${i}] must be a string`)
    }
    out.push(value[i] as string)
  }
  return out
}

export function asArgvArray(value: unknown, label: string): string[] {
  const out = asAnyStringArray(value, label, 1)
  if (out[0]?.trim().length === 0) {
    throw new Error(`${label}[0] must be a non-empty string`)
  }
  return out
}

export function asStringRecord(value: unknown, label: string): Record<string, string> {
  const obj = asRecord(value, label)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string`)
    out[k] = v
  }
  return out
}

export function asEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${label} must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}
