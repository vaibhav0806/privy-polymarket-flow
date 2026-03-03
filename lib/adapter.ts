import { ethers } from 'ethers';
import type { WalletClient } from 'viem';

/**
 * Wraps a viem WalletClient as an ethers v5 Signer.
 * Required because @polymarket/clob-client expects an ethers v5 Signer.
 */
export class ViemEthersSigner extends ethers.Signer {
  constructor(
    public readonly walletClient: WalletClient,
    readonly provider: ethers.providers.Provider,
  ) {
    super();
    ethers.utils.defineReadOnly(this, 'provider', provider);
  }

  async getAddress(): Promise<string> {
    return this.walletClient.account!.address;
  }

  async signMessage(message: string | ethers.utils.Bytes): Promise<string> {
    if (typeof message === 'string') {
      return this.walletClient.signMessage({
        account: this.walletClient.account!,
        message,
      });
    }
    const raw = ethers.utils.arrayify(message);
    return this.walletClient.signMessage({
      account: this.walletClient.account!,
      message: { raw },
    });
  }

  async signTransaction(_tx: ethers.providers.TransactionRequest): Promise<string> {
    throw new Error('signTransaction not supported — use sendTransaction');
  }

  async _signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    return this.walletClient.signTypedData({
      account: this.walletClient.account!,
      domain: {
        name: domain.name,
        version: domain.version,
        chainId: domain.chainId ? Number(domain.chainId) : undefined,
        verifyingContract: domain.verifyingContract as `0x${string}` | undefined,
        salt: domain.salt as `0x${string}` | undefined,
      },
      types: types as any,
      primaryType: inferPrimaryType(types),
      message: value,
    });
  }

  connect(provider: ethers.providers.Provider): ViemEthersSigner {
    return new ViemEthersSigner(this.walletClient, provider);
  }
}

/** The primary type is the one not referenced as a field type by any other type. */
function inferPrimaryType(types: Record<string, ethers.TypedDataField[]>): string {
  const referenced = new Set<string>();
  for (const fields of Object.values(types)) {
    for (const f of fields) {
      const base = f.type.replace(/\[.*\]$/, '');
      if (types[base]) referenced.add(base);
    }
  }
  const primary = Object.keys(types).find((t) => !referenced.has(t));
  if (!primary) throw new Error('Cannot infer EIP-712 primaryType from types object');
  return primary;
}
