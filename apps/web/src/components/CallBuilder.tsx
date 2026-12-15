import type { DropCall, DropStepJson } from '@cowprotocol/cow-drop-sdk'
import { useMemo, useState, type ReactNode } from 'react'
import { encodeFunctionData, isAddress, parseAbi, type Abi, type AbiFunction } from 'viem'

/**
 * Build a call from the drop, from an ABI: a recipe's `raw` step (see `rawStep`), or an extra call in a
 * recovery. Every argument is a literal. A `delegatecall` runs the target's code *as the drop*, admin
 * slot included, so it is a plain call by default and asks twice before it is not.
 */
export function CallBuilder({
  onAdd,
  onError,
  addLabel,
  valueHint,
  children,
}: {
  /** The call, and a short description of it for a list. */
  onAdd: (call: DropCall, label: string) => void
  onError: (message: string) => void
  addLabel: string
  /** Under the value field. */
  valueHint?: ReactNode
  /** After the button: where the call goes. */
  children?: ReactNode
}) {
  const [signatures, setSignatures] = useState('function transfer(address to, uint256 amount)')
  const [selected, setSelected] = useState(0)
  const [args, setArgs] = useState<Record<string, string>>({})
  const [target, setTarget] = useState('')
  const [value, setValue] = useState('0')
  const [allowFailure, setAllowFailure] = useState(false)
  const [delegate, setDelegate] = useState(false)
  const [delegateConfirmed, setDelegateConfirmed] = useState(false)

  /**
   * Human-readable signatures first, a JSON ABI as the fallback — pasting the fragment straight out of
   * an explorer should work either way. Parse errors are shown rather than thrown: a half-typed
   * signature is the normal state of this box, not a failure.
   */
  const parsed = useMemo((): { functions: AbiFunction[]; error: string | null } => {
    const text = signatures.trim()
    if (!text) return { functions: [], error: null }

    let abi: Abi
    try {
      abi = text.startsWith('[') || text.startsWith('{')
        ? (JSON.parse(text) as Abi)
        : (parseAbi(text.split('\n').map((line) => line.trim()).filter(Boolean)) as Abi)
    } catch (cause) {
      return { functions: [], error: cause instanceof Error ? cause.message : String(cause) }
    }

    const functions = abi.filter((item): item is AbiFunction => item.type === 'function')
    return { functions, error: functions.length === 0 ? 'no functions in that ABI' : null }
  }, [signatures])

  const fn = parsed.functions[selected]

  const add = () => {
    if (!fn) return onError('Pick a function first.')
    if (!isAddress(target)) return onError(`Target is not an address: ${target || '(empty)'}`)
    if (delegate && !delegateConfirmed) return onError('Confirm the delegatecall warning first.')

    let wei: bigint
    try {
      // cow-shed sends no value with a delegatecall, so none is recorded for one.
      wei = delegate ? 0n : BigInt(value.trim() || '0')
    } catch {
      return onError(`Native value is not a whole number of wei: ${value}`)
    }

    try {
      const values = fn.inputs.map((_, index) => args[argKey(fn, index)] ?? '')
      const callData = encodeFunctionData({
        abi: parsed.functions as Abi,
        functionName: fn.name,
        args: fn.inputs.map((input, index) => coerce(values[index]!, input.type)),
      })

      onAdd(
        { target, callData, value: wei, allowFailure, isDelegateCall: delegate },
        `${fn.name}(${values.map(brief).join(', ')})`,
      )
    } catch (cause) {
      onError(`Could not encode the call: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  return (
    <div className="call-builder">
      <label>
        ABI
        <textarea
          value={signatures}
          spellCheck={false}
          rows={4}
          onChange={(event) => {
            setSignatures(event.target.value)
            setSelected(0)
            setArgs({})
          }}
        />
      </label>
      <p className="hint">
        One human-readable signature per line, or a JSON ABI pasted from an explorer.
      </p>
      {parsed.error && <p className="error">{parsed.error}</p>}

      {parsed.functions.length > 0 && (
        <>
          <label>
            Function
            <select value={selected} onChange={(event) => { setSelected(Number(event.target.value)); setArgs({}) }}>
              {parsed.functions.map((item, index) => (
                <option key={`${item.name}-${index}`} value={index}>
                  {item.name}({item.inputs.map((input) => input.type).join(', ')})
                </option>
              ))}
            </select>
          </label>

          {fn?.inputs.map((input, index) => (
            <label key={argKey(fn, index)}>
              <span className="arg-label">
                {input.name || `arg${index}`} <span className="hint">&middot; {input.type}</span>
              </span>
              <input
                value={args[argKey(fn, index)] ?? ''}
                spellCheck={false}
                placeholder={placeholderFor(input.type)}
                onChange={(event) => setArgs((prev) => ({ ...prev, [argKey(fn, index)]: event.target.value }))}
              />
            </label>
          ))}

          <label>
            Target
            <input
              value={target}
              spellCheck={false}
              placeholder="0x… the contract to call"
              onChange={(event) => setTarget(event.target.value)}
            />
          </label>

          <label>
            Native value (wei)
            <input
              value={delegate ? '0' : value}
              disabled={delegate}
              spellCheck={false}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          {delegate ? (
            <p className="hint">A delegatecall carries no native value.</p>
          ) : (
            valueHint && <p className="hint">{valueHint}</p>
          )}

          <label className="inline">
            <input type="checkbox" checked={allowFailure} onChange={(event) => setAllowFailure(event.target.checked)} />
            Carry on if this call reverts
          </label>

          <label className="inline">
            <input
              type="checkbox"
              checked={delegate}
              onChange={(event) => {
                setDelegate(event.target.checked)
                setDelegateConfirmed(false)
              }}
            />
            Run as a delegatecall
          </label>

          {delegate && (
            <div className="warn-box">
              <p>
                A delegatecall runs the target’s code <strong>as the drop</strong>. It can move any
                balance the drop holds and rewrite the shed’s own storage — including the admin that
                your rescue path depends on. Only do this for a contract you have read.
              </p>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={delegateConfirmed}
                  onChange={(event) => setDelegateConfirmed(event.target.checked)}
                />
                I have read the target’s code and want it to run as the drop
              </label>
            </div>
          )}

          <div className="actions">
            <button onClick={add} disabled={!fn || (delegate && !delegateConfirmed)}>
              {addLabel}
            </button>
          </div>
          {children}
        </>
      )}
    </div>
  )
}

/** A call as a recipe's `raw` step, leaving out the defaults so the recipe file stays readable. */
export function rawStep(call: DropCall): DropStepJson {
  return {
    type: 'raw',
    target: call.target,
    callData: call.callData,
    ...(call.value !== 0n ? { value: call.value.toString() } : {}),
    ...(call.allowFailure ? { allowFailure: true } : {}),
    ...(call.isDelegateCall ? { isDelegateCall: true } : {}),
  }
}

/** An argument, short enough for a list. */
function brief(raw: string): string {
  const text = raw.trim()
  if (isAddress(text)) return `${text.slice(0, 6)}…${text.slice(-4)}`
  return text.length > 18 ? `${text.slice(0, 16)}…` : text
}

/** Stable per-function key, so switching functions cannot carry a value onto a different argument. */
const argKey = (fn: AbiFunction, index: number) => `${fn.name}:${index}`

/**
 * Turn a text field into the type the ABI wants.
 *
 * Only the shapes a single input box can express. Anything structured — tuples, nested arrays — is
 * passed to viem as JSON and allowed to fail there, with the message shown, rather than being
 * half-guessed here.
 */
function coerce(raw: string, type: string): unknown {
  const text = raw.trim()
  if (type.endsWith(']') || type.startsWith('tuple')) return JSON.parse(text || '[]')
  if (type === 'bool') return text === 'true'
  if (type.startsWith('uint') || type.startsWith('int')) return BigInt(text || '0')
  return text
}

function placeholderFor(type: string): string {
  if (type === 'address') return '0x…'
  if (type.startsWith('bytes')) return '0x…'
  if (type === 'bool') return 'true or false'
  if (type.endsWith(']')) return '["…", "…"]'
  if (type.startsWith('uint') || type.startsWith('int')) return '0'
  return ''
}
