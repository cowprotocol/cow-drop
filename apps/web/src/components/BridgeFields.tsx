import { CCTP_CHAINS } from '@cowprotocol/cow-drop-sdk'
import type { Address } from 'viem'
import { formatUnits, isAddress } from 'viem'
import { useEffect, useState } from 'react'

import {
  bridgeDestinations,
  chainName,
  fetchCctpFees,
  forwardFeeAtoms,
  type BridgeForm,
  type BridgeProtocol,
} from '../lib/bridgeOut.js'
import { fetchTokenList, findToken, type TokenInfo } from '../lib/tokenList.js'
import { ChainLogo } from './ChainLogo.js'
import { RecipientField } from './DropPicker.js'
import { Select } from './Select.js'
import { TokenPicker } from './TokenPicker.js'
import { Tooltip } from './Tooltip.js'

const PROTOCOLS: { value: BridgeProtocol; label: string }[] = [
  { value: 'across', label: 'Across' },
  { value: 'cctp', label: 'CCTP' },
]

/** The bridge half of the recipe form: where the bridged token goes, and what the bridge may keep. */
export function BridgeFields({
  chainId,
  value,
  onChange,
  onSuggest,
  bridgedSymbol,
  owner,
}: {
  chainId: number
  value: BridgeForm
  onChange: (next: BridgeForm) => void
  /** A default filled in for the user, which must not count as them editing the form. */
  onSuggest: (patch: Partial<BridgeForm>) => void
  /** The token the drop bridges, for labels and for the destination token's default. */
  bridgedSymbol: string
  /** The drop's owner, which the recipient picker compares a drop's own owner against. */
  owner: string
}) {
  const update = (patch: Partial<BridgeForm>) => onChange({ ...value, ...patch })
  const destinations = bridgeDestinations(value.protocol, chainId)
  // A recipe can name a destination this page does not list; show it rather than misreport it.
  const destinationIds = destinations.includes(value.destinationChainId)
    ? destinations
    : [...destinations, value.destinationChainId]

  const [outputTokens, setOutputTokens] = useState<TokenInfo[]>([])
  useEffect(() => {
    if (value.protocol !== 'across') return
    let cancelled = false
    void fetchTokenList(value.destinationChainId).then((loaded) => {
      if (!cancelled) setOutputTokens(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [value.protocol, value.destinationChainId])

  /*
   * Default the destination token to the one with the bridged token's symbol. Only into a blank field:
   * a chosen token is part of the address, and replacing it would move the address unasked.
   */
  useEffect(() => {
    if (value.protocol !== 'across' || value.outputToken !== '') return
    const same = outputTokens.find((token) => token.symbol === bridgedSymbol)
    if (same) onSuggest({ outputToken: same.address, outputDecimals: same.decimals })
  }, [value.protocol, value.outputToken, outputTokens, bridgedSymbol, onSuggest])

  const [fees, setFees] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const askCircle = async () => {
    setAsking(true)
    setFees(null)
    try {
      const quote = await fetchCctpFees(chainId, value.destinationChainId)
      const mint = `up to ${formatUnits(quote.forwardFee, 6)} USDC to mint`
      // A zero fast fee means this chain's standard transfer is already fast: nothing to pay for.
      if (quote.fastBps === 0) {
        update({ cctpForwardFee: formatUnits(quote.forwardFee, 6), cctpFast: false, cctpMaxFeeBps: '' })
        setFees(`Standard is already fast from ${chainName(chainId)}, so Circle asks nothing for fast. It asks ${mint}.`)
        return
      }
      update({
        cctpForwardFee: formatUnits(quote.forwardFee, 6),
        ...(value.cctpFast ? { cctpMaxFeeBps: String(quote.fastBps) } : {}),
      })
      setFees(`Circle asks ${quote.fastBps} bps for fast, and ${mint}.`)
    } catch (cause) {
      setFees(`Could not ask Circle: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setAsking(false)
    }
  }

  const fee = 1 - Number(value.acrossPrice)
  const acrossFee =
    Number.isFinite(fee) && fee >= 0 && fee < 1 ? `pays the relayer ${+(fee * 100).toFixed(4)}%` : null
  const forwarding = forwardFeeAtoms(value.cctpForwardFee) > 0n

  return (
    <fieldset className="subsection">
      <legend>Bridge</legend>
      <div className="grid">
        <div className="choice-field">
          <span className="label-text">
            Bridge
            <Tooltip title="Bridge">
              <span>Across: a relayer pays out on the other side within seconds, for a share you set.</span>
              <span>CCTP: Circle burns USDC here and mints it there. Free at standard speed.</span>
            </Tooltip>
          </span>
          <div className="choice" role="radiogroup" aria-label="Bridge">
            {PROTOCOLS.map((option) => {
              const available = bridgeDestinations(option.value, chainId).length > 0
              return (
                <label key={option.value} className={value.protocol === option.value ? 'selected' : undefined}>
                  <input
                    type="radio"
                    name="bridge-protocol"
                    disabled={!available}
                    checked={value.protocol === option.value}
                    onChange={() => update({ protocol: option.value, outputToken: '' })}
                  />
                  {option.label}
                  {!available && <span className="hint"> (not on {chainName(chainId)})</span>}
                </label>
              )
            })}
          </div>
        </div>

        <Select
          label="To"
          value={value.destinationChainId}
          options={destinationIds.map((id) => ({
            value: id,
            label: chainName(id),
            icon: <ChainLogo chainId={id} />,
          }))}
          onChange={(id) => update({ destinationChainId: id, outputToken: '' })}
        />

        <RecipientField
          label={
            <>
              Recipient
              <Tooltip title="Recipient">
                <span>Who gets it on {chainName(value.destinationChainId)}. Blank means the owner.</span>
                <span>
                  One of your drops there carries on from it: a swap, a payment, another bridge. Nothing
                  activates it on arrival, so hand it to the keeper with this one.
                </span>
              </Tooltip>
            </>
          }
          value={value.recipient}
          onChange={(recipient) => update({ recipient })}
          placeholder="0x…, or one of your drops"
          constraints={{
            chainId: value.destinationChainId,
            token:
              value.protocol === 'cctp'
                ? CCTP_CHAINS[value.destinationChainId]?.usdc
                : isAddress(value.outputToken)
                  ? value.outputToken
                  : undefined,
            activation: 'keeper',
          }}
          pickerTitle={`Send to one of your drops on ${chainName(value.destinationChainId)}`}
          owner={owner}
        />

        {value.protocol === 'across' ? (
          <>
            <TokenPicker
              label={`Paid out in, on ${chainName(value.destinationChainId)}`}
              tokens={outputTokens}
              value={value.outputToken as Address}
              chainId={value.destinationChainId}
              onChange={(address) =>
                update({ outputToken: address, outputDecimals: findToken(outputTokens, address)?.decimals ?? 18 })
              }
            />
            <label>
              <span className="label-text">
                Recipient gets, per {bridgedSymbol} sent
                <Tooltip title="What the recipient gets">
                  <span>
                    Exactly this share arrives and the relayer keeps the rest, so it is the fee, not a
                    cap. Across quotes around 0.01–0.02% between L2s.
                  </span>
                  <span>Too tight and nobody fills it: Across refunds the drop after six hours.</span>
                </Tooltip>
              </span>
              <input
                inputMode="decimal"
                value={value.acrossPrice}
                onChange={(event) => update({ acrossPrice: event.target.value })}
              />
              {acrossFee && <span className="hint">{acrossFee}</span>}
            </label>
          </>
        ) : (
          <>
            <div className="choice-field">
              <span className="label-text">
                Speed
                <Tooltip title="Speed">
                  <span>Standard waits for finality: about 15 minutes from Ethereum or an L2. Free.</span>
                  <span>Fast is attested in seconds, for Circle&rsquo;s fee of about 1–1.4 bps.</span>
                </Tooltip>
              </span>
              <div className="choice" role="radiogroup" aria-label="Speed">
                {[
                  { fast: false, label: 'Standard' },
                  { fast: true, label: 'Fast' },
                ].map((option) => (
                  <label key={option.label} className={value.cctpFast === option.fast ? 'selected' : undefined}>
                    <input
                      type="radio"
                      name="cctp-speed"
                      checked={value.cctpFast === option.fast}
                      onChange={() => update({ cctpFast: option.fast })}
                    />
                    {option.label}
                  </label>
                ))}
              </div>
            </div>
            {value.cctpFast && (
              <label>
                <span className="label-text">
                  Fast fee cap (bps)
                  <Tooltip title="Fast fee cap">
                    Below Circle&rsquo;s rate the transfer quietly goes at standard speed instead.
                  </Tooltip>
                </span>
                <input
                  inputMode="numeric"
                  value={value.cctpMaxFeeBps}
                  onChange={(event) => update({ cctpMaxFeeBps: event.target.value })}
                />
              </label>
            )}
            <label>
              <span className="label-text">
                Minting fee (USDC)
                <Tooltip title="Minting fee">
                  <span>
                    Pays Circle to submit the mint on {chainName(value.destinationChainId)}. Circle keeps
                    all of it, whatever the gas costs.
                  </span>
                  <span>Blank: nobody is paid to, and someone has to submit it by hand.</span>
                </Tooltip>
              </span>
              <input
                inputMode="decimal"
                placeholder="blank: mint it yourself"
                value={value.cctpForwardFee}
                onChange={(event) => update({ cctpForwardFee: event.target.value })}
              />
              <button type="button" className="link" onClick={() => void askCircle()} disabled={asking}>
                {asking ? 'Asking Circle…' : 'Use Circle’s current fees'}
              </button>
              {fees && <span className="hint">{fees}</span>}
            </label>
          </>
        )}

        <label>
          <span className="label-text">
            Bridge at least
            <Tooltip title="Bridge at least">
              {value.protocol === 'across'
                ? 'Below this the drop waits for more. Without it, a balance too small for any relayer is refunded after six hours and sent again, over and over.'
                : 'Below this the drop waits for more. Keep it well above the minting fee, which the drop refuses to pay out of a balance it would swallow.'}
            </Tooltip>
          </span>
          <input
            placeholder={`whole ${bridgedSymbol}`}
            value={value.minAmount}
            onChange={(event) => update({ minAmount: event.target.value })}
          />
        </label>
      </div>

      {value.protocol === 'cctp' && !forwarding && (
        <p className="hint warn-note">
          Nobody is paid to mint: after the burn, someone has to submit Circle&rsquo;s attestation on{' '}
          {chainName(value.destinationChainId)}. Anyone may, but the keeper does not yet.
        </p>
      )}
      {value.protocol === 'across' && value.minAmount.trim() === '' && (
        <p className="hint warn-note">
          No minimum: a balance too small for any relayer to fill is refunded after six hours and sent
          again, over and over.
        </p>
      )}
    </fieldset>
  )
}
