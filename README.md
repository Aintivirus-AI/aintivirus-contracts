# AintiVirus CryptoMixer – Smart Contracts

Solidity contracts for the AintiVirus CryptoMixer: a non-custodial mixer using Merkle commitments and on-chain zk-SNARK verification for withdrawals. Transfers and configuration are coordinated through a factory; the mixer contract holds state (commitments, nullifiers, tree) while the factory handles token flows.

---

## Overview

- **Privacy model:** Users deposit with commitments recorded in a Merkle tree; withdrawals are authorized by a Groth16 proof verified by `Verifier.sol` (public signals include nullifier hash, recipient, root, fee, and relayer).
- **Stack:** Hardhat, Solidity `^0.8.28`, TypeScript tests, optional Foundry invariant tests under `test/foundry/`.

---

## Repository structure

```
aintivirus-contracts/
├── contracts/
│   ├── AintiVirusMixer.sol      # Commitments, nullifiers, Merkle tree, proof verification hooks
│   ├── AintiVirusFactory.sol    # Deployment and deposit/withdraw orchestration
│   ├── AintiVirusPayment.sol
│   ├── AintiVirusStaking.sol
│   ├── WETHGateway.sol
│   ├── Verifier.sol             # Groth16 verifier (generated for the mixer circuit)
│   ├── MerkleTreeWithHistory.sol
│   ├── libraries/Poseidon.sol
│   ├── tokens/Token.sol
│   ├── interfaces/
│   └── mock/                    # Test doubles (e.g. WETH, Verifier)
├── test/
│   ├── AintiVirusFactory.complex.test.ts
│   ├── helpers/proofGenerator.ts
│   ├── foundry/                 # Invariant tests (Foundry)
│   └── README.COMPLEX_TESTING.md
├── scripts/
│   └── deploy.ts
├── zk-circuit/
│   ├── mixer_final.zkey         # Proving key (large; may be gitignored in some setups)
│   ├── verification_key.json    # Used to align Verifier / tooling
│   └── mixer_js/                # WASM witness calculator (mixer.wasm, generate_witness.js, …)
├── hardhat.config.ts
├── package.json
└── README.md
```

The Circom source for the mixer circuit is not tracked in this tree; the exported artifacts live under `zk-circuit/` as above.

---

## Prerequisites

- **Node.js** 18 LTS or newer (recommended)
- **npm** or **yarn**
- For deployment to public networks: an Ethereum RPC URL and funded deployer key (see below)

---

## Getting started

1. **Clone and install**

   ```bash
   git clone <your-repo-url>
   cd aintivirus-contracts
   npm install
   ```

2. **Compile**

   ```bash
   npx hardhat compile
   # or
   npm run compile
   ```

3. **Run tests**

   ```bash
   npm test
   # Long-running / fuzz-style suite:
   npm run test:complex
   # Gas report:
   npm run test:gas
   ```

4. **Deploy**

   Set `PRIVKEY` and the appropriate RPC in a `.env` file (see `hardhat.config.ts`). Then:

   ```bash
   npm run deploy:devnet    # uses DEVNET_RPC_URL or SEPOLIA_RPC_URL
   npm run deploy:sepolia   # requires SEPOLIA_RPC_URL
   ```

   Optional deploy-related env vars include `TOKEN_ADDRESS` (use existing token), `TOKEN_NAME`, `TOKEN_SYMBOL`, `INFURA_KEY` / `INFURA_API_KEY`, `ETHERSCAN_API_KEY`, and `DEVNET_CHAIN_ID`.

5. **Lint / format (Solidity)**

   ```bash
   npm run lint
   npm run prettier:fix
   ```

---

## Security notes

- **Secrets:** Anyone who can generate valid proofs for a commitment controls the corresponding withdrawal path. Protect witness inputs and any material used to derive commitments/nullifiers.
- **Audits:** Do not use unaudited contracts on mainnet with real funds.
- **Keys:** Never commit private keys or `.env` files with secrets.

---

## Contributing

1. Fork the repository and create a branch (`feature/...` or `fix/...`).
2. Make changes, run `npm test` (and `npm run test:complex` when touching factory/mixer flows).
3. Open a pull request with a clear description of behavior changes.

---

## License

This project is licensed under the MIT License. If a `LICENSE` file is present in the repository root, it is authoritative; otherwise, confirm terms with the maintainers.
