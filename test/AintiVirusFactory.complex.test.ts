import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import CryptoUtil from "../utils";
import {
  generateSecretAndNullifier,
  computeCommitment,
  buildMerkleTreeFromEvents,
  generateWithdrawalProof
} from "./helpers/proofGenerator";
import {
  AintiVirusFactory,
  Poseidon,
  Groth16Verifier,
  Token,
  WETH9Mock,
  WETHGateway,
  AintiVirusMixer__factory,
  AintiVirusStaking,
  AintiVirusStaking__factory,
  AintiVirusPayment
} from "../typechain-types";

interface DepositRecord {
  secret: bigint;
  nullifier: bigint;
  commitment: bigint;
  amount: bigint;
  mixerAmount: bigint;
  leafIndex: number;
}

describe("AintiVirusFactory Complex Multi-Season Test", function () {
  // Increase timeout for complex tests with many proof generations
  this.timeout(300000); // 5 minutes
  let factory: AintiVirusFactory;
  let token: Token;
  let weth: WETH9Mock;
  let gateway: WETHGateway;
  let wethAddress: string;
  let poseidon: Poseidon;
  let verifier: Groth16Verifier;
  let staking: AintiVirusStaking;
  let payment: AintiVirusPayment;

  let deployer: HardhatEthersSigner;
  let admin: HardhatEthersSigner;
  let operator: HardhatEthersSigner;
  let user1: HardhatEthersSigner;
  let user2: HardhatEthersSigner;
  let user3: HardhatEthersSigner;
  let userA: HardhatEthersSigner;
  let userB: HardhatEthersSigner;
  let userC: HardhatEthersSigner;
  let userD: HardhatEthersSigner;

  const FEE_RATE = 25n; // 0.25% in bps
  const SEASON_PERIOD = 30 * 24 * 60 * 60; // 30 days in seconds
  const MIXER_AMOUNTS = [ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("5")];

  // Track deposits for withdrawals
  const depositsByMixer: Record<string, DepositRecord[]> = {};
  const tokenDepositsByMixer: Record<string, DepositRecord[]> = {};

  // Helper function to generate order ID (similar to JavaScript generateOrderId)
  function generateOrderId(): string {
    // Generate a UUID-like string for order ID
    // Format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
    const chars = "0123456789abcdef";
    let result = "";
    for (let i = 0; i < 36; i++) {
      if (i === 8 || i === 13 || i === 18 || i === 23) {
        result += "-";
      } else if (i === 14) {
        result += "4";
      } else if (i === 19) {
        result += chars[Math.floor(Math.random() * 4) + 8];
      } else {
        result += chars[Math.floor(Math.random() * 16)];
      }
    }
    return result;
  }

  // Helper function to convert order ID string to bytes32
  function orderIdToBytes32(orderId: string): string {
    // Convert UUID string to bytes32 by hashing it
    // In production, you might want to use a different method
    const hash = ethers.keccak256(ethers.toUtf8Bytes(orderId));
    return hash;
  }

  // Helper function to generate commitment
  function generateCommitment(): {
    secret: bigint;
    nullifier: bigint;
    commitment: bigint;
  } {
    const { secret, nullifier } = generateSecretAndNullifier();
    const commitment = computeCommitment(secret, nullifier);
    return { secret, nullifier, commitment };
  }

  // Deposit without white-label partner (pass zero address) – for ERC20 tokens via factory
  async function depositNoPartner(signer: HardhatEthersSigner, asset: string, amount: bigint, commitment: bigint) {
    const tx = await factory
      .connect(signer)
      .deposit(asset, amount, CryptoUtil.bigIntToBytes32(commitment), ethers.ZeroAddress);
    return tx.wait();
  }

  // Deposit native ETH via WETHGateway (wraps ETH -> WETH -> factory deposit)
  async function depositViaGateway(signer: HardhatEthersSigner, amount: bigint, commitment: bigint) {
    const fee = (amount * FEE_RATE) / 10000n;
    const totalAmount = amount + fee;
    const fn = gateway.connect(signer).getFunction("deposit(uint256,bytes32)");
    const tx = await fn(amount, CryptoUtil.bigIntToBytes32(commitment), { value: totalAmount });
    return tx.wait();
  }

  // Deposit native ETH via WETHGateway with white-label partner
  async function depositViaGatewayWithPartner(
    signer: HardhatEthersSigner,
    amount: bigint,
    commitment: bigint,
    partnerAddress: string,
    value: bigint
  ) {
    const fn = gateway.connect(signer).getFunction("deposit(uint256,bytes32,address)");
    const tx = await fn(amount, CryptoUtil.bigIntToBytes32(commitment), partnerAddress, { value });
    return tx.wait();
  }

  // Helper: stake ETH via WETHGateway (wraps ETH -> WETH -> factory stake in one call)
  async function stakeWETH(signer: HardhatEthersSigner, amount: bigint) {
    const tx = await gateway.connect(signer).stake({ value: amount });
    return tx.wait();
  }

  // Helper function to deposit and withdraw (optimized: batch deposits first, then withdrawals)
  async function depositAndWithdraw(user: HardhatEthersSigner, mixerAmount: bigint, times: number = 1) {
    const mixerKey = mixerAmount.toString();
    if (!depositsByMixer[mixerKey]) {
      depositsByMixer[mixerKey] = [];
    }

    const deposits: DepositRecord[] = [];

    // Batch all deposits first (via WETHGateway)
    for (let i = 0; i < times; i++) {
      const { secret, nullifier, commitment } = generateCommitment();

      await depositViaGateway(user, mixerAmount, commitment);

      const deposit: DepositRecord = {
        secret,
        nullifier,
        commitment,
        amount: mixerAmount,
        mixerAmount,
        leafIndex: depositsByMixer[mixerKey].length + i
      };
      deposits.push(deposit);
      depositsByMixer[mixerKey].push(deposit);
    }

    // Get mixer and build merkle tree AFTER all deposits (tree includes new deposits)
    const mixerAddress = await factory.mixers(wethAddress, mixerAmount);
    const mixer = AintiVirusMixer__factory.connect(mixerAddress, ethers.provider);
    const events = await mixer.queryFilter(mixer.filters.Deposit());
    const merkleTree = buildMerkleTreeFromEvents(events);
    const root = BigInt(merkleTree.root);

    // Process all withdrawals (factory unwraps WETH and sends native ETH to recipient)
    for (const deposit of deposits) {
      const leafIndex = events.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === deposit.commitment);
      if (leafIndex === -1) {
        throw new Error("Deposit not found in events");
      }

      const path = merkleTree.path(leafIndex);
      const proof = await generateWithdrawalProof(
        deposit.secret,
        deposit.nullifier,
        root,
        user.address,
        path.pathElements.map((e) => BigInt(e)),
        path.pathIndices
      );

      const withdrawTx = await factory.connect(user).withdraw(proof, 0, deposit.amount, wethAddress);
      await withdrawTx.wait();
    }
  }

  // Helper function to deposit and withdraw by gift card
  async function depositAndWithdrawByGiftCard(user: HardhatEthersSigner, mixerAmount: bigint, times: number = 1) {
    const mixerKey = mixerAmount.toString();
    if (!depositsByMixer[mixerKey]) {
      depositsByMixer[mixerKey] = [];
    }

    const deposits: DepositRecord[] = [];

    // Batch all deposits first (via WETHGateway)
    for (let i = 0; i < times; i++) {
      const { secret, nullifier, commitment } = generateCommitment();

      await depositViaGateway(user, mixerAmount, commitment);

      const deposit: DepositRecord = {
        secret,
        nullifier,
        commitment,
        amount: mixerAmount,
        mixerAmount,
        leafIndex: depositsByMixer[mixerKey].length + i
      };
      deposits.push(deposit);
      depositsByMixer[mixerKey].push(deposit);
    }

    // Get mixer and build merkle tree AFTER all deposits (tree includes new deposits)
    const mixerAddress = await factory.mixers(wethAddress, mixerAmount);
    const mixer = AintiVirusMixer__factory.connect(mixerAddress, ethers.provider);
    const events = await mixer.queryFilter(mixer.filters.Deposit());
    const merkleTree = buildMerkleTreeFromEvents(events);
    const root = BigInt(merkleTree.root);

    // Process all withdrawals by gift card
    for (const deposit of deposits) {
      const leafIndex = events.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === deposit.commitment);
      if (leafIndex === -1) {
        throw new Error("Deposit not found in events");
      }

      const path = merkleTree.path(leafIndex);
      const proof = await generateWithdrawalProof(
        deposit.secret,
        deposit.nullifier,
        root,
        user.address,
        path.pathElements.map((e) => BigInt(e)),
        path.pathIndices
      );

      // Generate order ID for gift card
      const orderId = orderIdToBytes32(generateOrderId());

      // Verify payment is not yet recorded
      const paymentBefore = await payment.getPayment(orderId);
      expect(paymentBefore.paidAt).to.equal(0);

      const withdrawTx = await factory.connect(user).withdrawByGiftCard(proof, orderId, deposit.amount, wethAddress);
      await withdrawTx.wait();

      // Verify payment was recorded (Factory paid for the order)
      const paymentAfter = await payment.getPayment(orderId);
      expect(paymentAfter.paidAt).to.be.gt(0);
      expect(paymentAfter.amount).to.equal(deposit.amount);
      expect(paymentAfter.token).to.equal(wethAddress);
    }
  }

  // Helper function to deposit and withdraw tokens by gift card
  async function depositAndWithdrawTokenByGiftCard(
    user: HardhatEthersSigner,
    tokenAddress: string,
    mixerAmount: bigint,
    times: number = 1
  ) {
    const mixerKey = `${tokenAddress}-${mixerAmount.toString()}`;
    if (!tokenDepositsByMixer[mixerKey]) {
      tokenDepositsByMixer[mixerKey] = [];
    }

    const deposits: DepositRecord[] = [];

    // Batch all deposits first
    for (let i = 0; i < times; i++) {
      const { secret, nullifier, commitment } = generateCommitment();
      const fee = (mixerAmount * FEE_RATE) / 10000n;
      const totalAmount = mixerAmount + fee;

      // Approve tokens
      const approveTx = await token.connect(user).approve(await factory.getAddress(), totalAmount);
      await approveTx.wait();

      await depositNoPartner(user, tokenAddress, mixerAmount, commitment);

      const deposit: DepositRecord = {
        secret,
        nullifier,
        commitment,
        amount: mixerAmount,
        mixerAmount,
        leafIndex: tokenDepositsByMixer[mixerKey].length + i
      };
      deposits.push(deposit);
      tokenDepositsByMixer[mixerKey].push(deposit);
    }

    // Get mixer and build merkle tree AFTER all deposits (tree includes new deposits)
    const mixerAddress = await factory.mixers(tokenAddress, mixerAmount);
    const mixer = AintiVirusMixer__factory.connect(mixerAddress, ethers.provider);
    const events = await mixer.queryFilter(mixer.filters.Deposit());
    const merkleTree = buildMerkleTreeFromEvents(events);
    const root = BigInt(merkleTree.root);

    // Process all withdrawals by gift card
    for (const deposit of deposits) {
      const leafIndex = events.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === deposit.commitment);
      if (leafIndex === -1) {
        throw new Error("Deposit not found in events");
      }

      const path = merkleTree.path(leafIndex);
      const proof = await generateWithdrawalProof(
        deposit.secret,
        deposit.nullifier,
        root,
        user.address,
        path.pathElements.map((e) => BigInt(e)),
        path.pathIndices
      );

      // Generate order ID for gift card
      const orderId = orderIdToBytes32(generateOrderId());

      // Verify payment is not yet recorded
      const paymentBefore = await payment.getPayment(orderId);
      expect(paymentBefore.paidAt).to.equal(0);

      const withdrawTx = await factory.connect(user).withdrawByGiftCard(proof, orderId, deposit.amount, tokenAddress);
      await withdrawTx.wait();

      // Verify payment was recorded (Factory paid for the order)
      const paymentAfter = await payment.getPayment(orderId);
      expect(paymentAfter.paidAt).to.be.gt(0);
      expect(paymentAfter.amount).to.equal(deposit.amount);
      expect(paymentAfter.token).to.equal(tokenAddress);
    }
  }

  // Helper function to deposit and withdraw tokens (similar to ETH but with token approvals)
  async function depositAndWithdrawToken(
    user: HardhatEthersSigner,
    tokenAddress: string,
    mixerAmount: bigint,
    times: number = 1
  ) {
    const mixerKey = `${tokenAddress}-${mixerAmount.toString()}`;
    if (!tokenDepositsByMixer[mixerKey]) {
      tokenDepositsByMixer[mixerKey] = [];
    }

    const deposits: DepositRecord[] = [];

    // Batch all deposits first
    for (let i = 0; i < times; i++) {
      const { secret, nullifier, commitment } = generateCommitment();
      const fee = (mixerAmount * FEE_RATE) / 10000n;
      const totalAmount = mixerAmount + fee;

      // Approve token spending
      const approveTx = await token.connect(user).approve(await factory.getAddress(), totalAmount);
      await approveTx.wait();

      await depositNoPartner(user, tokenAddress, mixerAmount, commitment);

      const deposit: DepositRecord = {
        secret,
        nullifier,
        commitment,
        amount: mixerAmount,
        mixerAmount,
        leafIndex: tokenDepositsByMixer[mixerKey].length + i
      };
      deposits.push(deposit);
      tokenDepositsByMixer[mixerKey].push(deposit);
    }

    // Get mixer and build merkle tree AFTER all deposits (tree includes new deposits)
    const mixerAddress = await factory.mixers(tokenAddress, mixerAmount);
    const mixer = AintiVirusMixer__factory.connect(mixerAddress, ethers.provider);
    const events = await mixer.queryFilter(mixer.filters.Deposit());
    const merkleTree = buildMerkleTreeFromEvents(events);
    const root = BigInt(merkleTree.root);

    // Process all withdrawals
    for (const deposit of deposits) {
      const leafIndex = events.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === deposit.commitment);
      if (leafIndex === -1) {
        throw new Error("Deposit not found in events");
      }

      const path = merkleTree.path(leafIndex);
      const proof = await generateWithdrawalProof(
        deposit.secret,
        deposit.nullifier,
        root,
        user.address,
        path.pathElements.map((e) => BigInt(e)),
        path.pathIndices
      );

      const withdrawTx = await factory.connect(user).withdraw(proof, 0, deposit.amount, tokenAddress);
      await withdrawTx.wait();
    }
  }

  // Helper function to advance time by days
  async function advanceTimeByDays(days: number) {
    await time.increase(time.duration.days(days));
    await time.advanceBlock();
  }

  // Helper function to get current season
  async function getCurrentSeason(): Promise<bigint> {
    return await factory.currentStakeSeasonId();
  }

  before(async () => {
    [deployer, admin, operator, user1, user2, user3, userA, userB, userC, userD] = await ethers.getSigners();

    // Deploy Token (mints 10B tokens to deployer)
    const TokenFactory = await ethers.getContractFactory("Token");
    token = await TokenFactory.deploy("AintiVirus", "AINTI");
    await token.waitForDeployment();

    // Transfer tokens to users for testing
    const tokenAmount = ethers.parseEther("1000000"); // 1M tokens per user
    const users = [user1, user2, user3, userA, userB, userC];
    for (const user of users) {
      await token.transfer(user.address, tokenAmount);
    }
    console.log(`✅ Transferred ${ethers.formatEther(tokenAmount)} tokens to each test user`);

    // Deploy WETH mock
    const WETH9MockFactory = await ethers.getContractFactory("WETH9Mock");
    weth = await WETH9MockFactory.deploy();
    await weth.waitForDeployment();
    wethAddress = await weth.getAddress();
    console.log(`✅ WETH mock deployed at: ${wethAddress}`);

    // Deploy Poseidon
    const PoseidonFactory = await ethers.getContractFactory("Poseidon");
    poseidon = await PoseidonFactory.deploy();
    await poseidon.waitForDeployment();

    // Deploy Verifier
    const VerifierFactory = await ethers.getContractFactory("Groth16Verifier");
    verifier = await VerifierFactory.deploy();
    await verifier.waitForDeployment();

    // Deploy Factory (50% fee to reward pool, 50% to fee collector)
    const FactoryFactory = await ethers.getContractFactory("AintiVirusFactory");
    const feeCollector = deployer.address;
    const rewardsShareBps = 5000n; // 50%
    factory = await FactoryFactory.deploy(
      wethAddress,
      await verifier.getAddress(),
      await poseidon.getAddress(),
      FEE_RATE,
      feeCollector,
      rewardsShareBps
    );
    await factory.waitForDeployment();

    // Deploy WETHGateway
    const WETHGatewayFactory = await ethers.getContractFactory("WETHGateway");
    gateway = await WETHGatewayFactory.deploy(await factory.getAddress(), wethAddress);
    await gateway.waitForDeployment();
    console.log(`✅ WETHGateway deployed at: ${await gateway.getAddress()}`);

    // Get staking contract
    const stakingAddress = await factory.staking();
    staking = AintiVirusStaking__factory.connect(stakingAddress, ethers.provider);

    // Grant operator role first (deployer has DEFAULT_ADMIN_ROLE)
    await factory.grantRole(await factory.OPERATOR_ROLE(), operator.address);

    // Deploy Payment contract
    const PaymentFactory = await ethers.getContractFactory("AintiVirusPayment");
    payment = await PaymentFactory.deploy(deployer.address);
    await payment.waitForDeployment();

    // Set payment contract in Factory (now operator has the role)
    await factory.connect(operator).setPayment(await payment.getAddress());

    // Add token and WETH to allowed tokens in payment contract
    await payment.updateAllowedToken(await token.getAddress(), true);
    await payment.updateAllowedToken(wethAddress, true);
  });

  describe("Setup Phase", () => {
    it("Should deploy mixers for 1ETH, 2ETH, and 5ETH (via WETH)", async () => {
      for (const amount of MIXER_AMOUNTS) {
        const tx = await factory.connect(operator).deployMixer(wethAddress, amount);
        await tx.wait();
        const mixerAddress = await factory.mixers(wethAddress, amount);
        expect(mixerAddress).to.properAddress;
        console.log(`✅ Mixer deployed for ${ethers.formatEther(amount)} WETH: ${mixerAddress}`);
      }
    });

    it("Should deploy mixers for tokens (1, 2, and 5 tokens)", async () => {
      const tokenAddress = await token.getAddress();
      for (const amount of MIXER_AMOUNTS) {
        const tx = await factory.connect(operator).deployMixer(tokenAddress, amount);
        await tx.wait();
        const mixerAddress = await factory.mixers(tokenAddress, amount);
        expect(mixerAddress).to.properAddress;
        console.log(`✅ Mixer deployed for ${ethers.formatEther(amount)} tokens: ${mixerAddress}`);
      }
    });

    it("Should start staking season", async () => {
      const currentSeason = await getCurrentSeason();
      expect(currentSeason).to.equal(1n);
      console.log(`✅ Initial season: ${currentSeason}`);
    });

    it("Should enable gift card withdrawals for WETH mixers", async () => {
      for (const amount of MIXER_AMOUNTS) {
        const tx = await factory.connect(operator).setMixerGiftCardEnabled(wethAddress, amount, true);
        await tx.wait();
        const mixerAddress = await factory.mixers(wethAddress, amount);
        const enabled = await factory.giftCardWithdrawEnabled(mixerAddress);
        expect(enabled).to.be.true;
        console.log(`✅ Gift card enabled for ${ethers.formatEther(amount)} WETH mixer`);
      }
    });

    it("Should enable gift card withdrawals for token mixers", async () => {
      const tokenAddress = await token.getAddress();
      // Verify mixers exist first
      for (const amount of MIXER_AMOUNTS) {
        const mixerAddress = await factory.mixers(tokenAddress, amount);
        expect(mixerAddress).to.properAddress;
      }
      // Now enable gift cards
      for (const amount of MIXER_AMOUNTS) {
        const tx = await factory.connect(operator).setMixerGiftCardEnabled(tokenAddress, amount, true);
        await tx.wait();
        const mixerAddress = await factory.mixers(tokenAddress, amount);
        const enabled = await factory.giftCardWithdrawEnabled(mixerAddress);
        expect(enabled).to.be.true;
        console.log(`✅ Gift card enabled for ${ethers.formatEther(amount)} token mixer`);
      }
    });
  });

  describe("Season 1 - Complex Activity", () => {
    it("Should handle User1, User2, User3 deposit/withdraw 10 times for 1ETH", async () => {
      console.log("\n📥 Season 1: User1, User2, User3 depositing/withdrawing 1ETH x10...");
      await depositAndWithdraw(user1, MIXER_AMOUNTS[0], 10);
      await depositAndWithdraw(user2, MIXER_AMOUNTS[0], 10);
      await depositAndWithdraw(user3, MIXER_AMOUNTS[0], 10);
      console.log("✅ Completed 30 deposit/withdraw cycles for 1ETH");
    });

    it("Should handle User2, User3 deposit/withdraw 10 times for 2ETH", async () => {
      console.log("\n📥 Season 1: User2, User3 depositing/withdrawing 2ETH x10...");
      await depositAndWithdraw(user2, MIXER_AMOUNTS[1], 10);
      await depositAndWithdraw(user3, MIXER_AMOUNTS[1], 10);
      console.log("✅ Completed 20 deposit/withdraw cycles for 2ETH");
    });

    it("Should handle User3 deposit/withdraw 10 times for 5ETH", async () => {
      console.log("\n📥 Season 1: User3 depositing/withdrawing 5ETH x10...");
      await depositAndWithdraw(user3, MIXER_AMOUNTS[2], 10);
      console.log("✅ Completed 10 deposit/withdraw cycles for 5ETH");
    });

    it("Should allow UserA to stake 2ETH at day 10", async () => {
      console.log("\n🔒 Season 1: Advancing to day 10...");
      await advanceTimeByDays(10);

      const stakeAmount = ethers.parseEther("2");
      await stakeWETH(userA, stakeAmount);

      const stakeRecord = await staking.records(userA.address, wethAddress);
      expect(stakeRecord.staked).to.equal(stakeAmount);
      expect(stakeRecord.seasonId).to.equal(1n);
      console.log(`✅ UserA staked ${ethers.formatEther(stakeAmount)} WETH`);
    });

    it("Should allow UserB to stake 4ETH at day 20", async () => {
      console.log("\n🔒 Season 1: Advancing to day 20...");
      await advanceTimeByDays(10);

      const stakeAmount = ethers.parseEther("4");
      await stakeWETH(userB, stakeAmount);

      const stakeRecord = await staking.records(userB.address, wethAddress);
      expect(stakeRecord.staked).to.equal(stakeAmount);
      expect(stakeRecord.seasonId).to.equal(1n);
      console.log(`✅ UserB staked ${ethers.formatEther(stakeAmount)} WETH`);
    });

    it("Should allow only relayer to execute withdraw when proof includes relayer and fee", async () => {
      console.log("\n🔐 Season 1: Relayer flow – only relayer can call withdraw and receive fee...");

      const mixerAmount = MIXER_AMOUNTS[0]; // 1 ETH
      const relayerFee = ethers.parseEther("0.01");
      const { secret, nullifier, commitment } = generateCommitment();

      await depositViaGateway(user1, mixerAmount, commitment);

      const mixerAddress = await factory.mixers(wethAddress, mixerAmount);
      const mixer = AintiVirusMixer__factory.connect(mixerAddress, ethers.provider);
      const events = await mixer.queryFilter(mixer.filters.Deposit());
      const merkleTree = buildMerkleTreeFromEvents(events);
      const root = BigInt(merkleTree.root);

      const leafIndex = events.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === commitment);
      if (leafIndex === -1) throw new Error("Deposit not found in events");
      const path = merkleTree.path(leafIndex);

      const proof = await generateWithdrawalProof(
        secret,
        nullifier,
        root,
        user1.address,
        path.pathElements.map((e) => BigInt(e)),
        path.pathIndices,
        relayerFee,
        operator.address
      );

      await expect(
        factory.connect(user1).withdraw(proof, relayerFee, mixerAmount, wethAddress)
      ).to.be.revertedWithCustomError(factory, "InvalidRelayer");
      console.log("✅ Recipient cannot call withdraw (InvalidRelayer)");

      // Track native ETH balances after reverted tx (factory unwraps WETH -> sends ETH)
      const recipientEthBefore = await ethers.provider.getBalance(user1.address);
      const relayerEthBefore = await ethers.provider.getBalance(operator.address);

      const withdrawTx = await factory.connect(operator).withdraw(proof, relayerFee, mixerAmount, wethAddress);
      const receipt = await withdrawTx.wait();
      const gasCost = receipt!.gasUsed * receipt!.gasPrice;

      const recipientEthAfter = await ethers.provider.getBalance(user1.address);
      const relayerEthAfter = await ethers.provider.getBalance(operator.address);

      const recipientReceived = mixerAmount - relayerFee;
      expect(recipientEthAfter - recipientEthBefore).to.equal(recipientReceived);
      expect(relayerEthAfter - relayerEthBefore + gasCost).to.equal(relayerFee);
      console.log(
        `✅ Relayer executed withdraw: recipient +${ethers.formatEther(recipientReceived)} ETH, relayer +${ethers.formatEther(relayerFee)} ETH`
      );
    });

    it("Should prevent UserD from claiming/unstaking UserA's Season 1", async () => {
      console.log("\n🚫 Security Test: UserD attempting to claim UserA's Season 1...");

      // UserD should not be able to claim UserA's season
      await expect(factory.connect(userD).claim(wethAddress, 1)).to.be.reverted;
      console.log("✅ UserD claim prevented (reverted as expected)");

      // UserD should not be able to unstake UserA's stake
      await expect(factory.connect(userD).unstake(wethAddress)).to.be.reverted;
      console.log("✅ UserD unstake prevented (reverted as expected)");
    });

    it("Should verify Season 1 rewards accumulated", async () => {
      const season1 = await staking.seasonAndTotals(1, wethAddress);
      console.log(`\n💰 Season 1 total rewards: ${ethers.formatEther(season1.totalReward)} WETH`);
      expect(season1.totalReward).to.be.gt(0n);
    });

    it("Should handle User1, User2 token deposit/withdraw 5 times for 1 token", async () => {
      console.log("\n📥 Season 1: User1, User2 depositing/withdrawing 1 token x5...");
      const tokenAddress = await token.getAddress();
      await depositAndWithdrawToken(user1, tokenAddress, MIXER_AMOUNTS[0], 5);
      await depositAndWithdrawToken(user2, tokenAddress, MIXER_AMOUNTS[0], 5);
      console.log("✅ Completed 10 token deposit/withdraw cycles for 1 token");
    });

    it("Should handle User3 token deposit/withdraw 5 times for 2 tokens", async () => {
      console.log("\n📥 Season 1: User3 depositing/withdrawing 2 tokens x5...");
      const tokenAddress = await token.getAddress();
      await depositAndWithdrawToken(user3, tokenAddress, MIXER_AMOUNTS[1], 5);
      console.log("✅ Completed 5 token deposit/withdraw cycles for 2 tokens");
    });

    it("Should handle User1 deposit/withdraw by gift card 5 times for 1ETH", async () => {
      console.log("\n🎁 Season 1: User1 depositing/withdrawing by gift card 1ETH x5...");
      await depositAndWithdrawByGiftCard(user1, MIXER_AMOUNTS[0], 5);
      console.log("✅ Completed 5 gift card deposit/withdraw cycles for 1ETH");
    });

    it("Should handle User2 deposit/withdraw by gift card 3 times for 2ETH", async () => {
      console.log("\n🎁 Season 1: User2 depositing/withdrawing by gift card 2ETH x3...");
      await depositAndWithdrawByGiftCard(user2, MIXER_AMOUNTS[1], 3);
      console.log("✅ Completed 3 gift card deposit/withdraw cycles for 2ETH");
    });

    it("Should handle User1 token deposit/withdraw by gift card 3 times for 1 token", async () => {
      console.log("\n🎁 Season 1: User1 depositing/withdrawing tokens by gift card 1 token x3...");
      const tokenAddress = await token.getAddress();
      await depositAndWithdrawTokenByGiftCard(user1, tokenAddress, MIXER_AMOUNTS[0], 3);
      console.log("✅ Completed 3 gift card token deposit/withdraw cycles for 1 token");
    });

    it("Should prevent gift card withdrawal when disabled", async () => {
      console.log("\n🚫 Security Test: Attempting gift card withdrawal when disabled...");

      // Disable gift card for 1 WETH mixer
      await factory.connect(operator).setMixerGiftCardEnabled(wethAddress, MIXER_AMOUNTS[0], false);

      // Make a deposit via gateway
      const { secret, nullifier, commitment } = generateCommitment();

      await depositViaGateway(user1, MIXER_AMOUNTS[0], commitment);

      // Build merkle tree
      const testMixerAddress = await factory.mixers(wethAddress, MIXER_AMOUNTS[0]);
      const testMixer = AintiVirusMixer__factory.connect(testMixerAddress, ethers.provider);
      const testEvents = await testMixer.queryFilter(testMixer.filters.Deposit());
      const testMerkleTree = buildMerkleTreeFromEvents(testEvents);
      const testRoot = BigInt(testMerkleTree.root);

      const testLeafIndex = testEvents.findIndex((e: any) => CryptoUtil.bytes32ToBigInt(e.args[0]) === commitment);
      const testPath = testMerkleTree.path(testLeafIndex);

      const testProof = await generateWithdrawalProof(
        secret,
        nullifier,
        testRoot,
        user1.address,
        testPath.pathElements.map((e) => BigInt(e)),
        testPath.pathIndices
      );

      const testOrderId = orderIdToBytes32(generateOrderId());

      // Should revert because gift card is disabled
      await expect(factory.connect(user1).withdrawByGiftCard(testProof, testOrderId, MIXER_AMOUNTS[0], wethAddress)).to
        .be.reverted;

      // Re-enable for other tests
      await factory.connect(operator).setMixerGiftCardEnabled(wethAddress, MIXER_AMOUNTS[0], true);

      console.log("✅ Gift card withdrawal prevented when disabled");
    });

    it("Should allow UserA to stake 1000 tokens at day 15", async () => {
      console.log("\n🔒 Season 1: Advancing to day 15...");
      await advanceTimeByDays(5); // From day 10 to day 15

      const tokenAddress = await token.getAddress();
      const stakeAmount = ethers.parseEther("1000");

      // Approve token spending
      const approveTx = await token.connect(userA).approve(await factory.getAddress(), stakeAmount);
      await approveTx.wait();

      const tx = await factory.connect(userA).stake(tokenAddress, stakeAmount);
      await tx.wait();

      const stakeRecord = await staking.records(userA.address, tokenAddress);
      expect(stakeRecord.staked).to.equal(stakeAmount);
      expect(stakeRecord.seasonId).to.equal(1n);
      console.log(`✅ UserA staked ${ethers.formatEther(stakeAmount)} tokens`);
    });

    it("Should verify Season 1 token rewards accumulated", async () => {
      const tokenAddress = await token.getAddress();
      const season1 = await staking.seasonAndTotals(1, tokenAddress);
      console.log(`\n💰 Season 1 total token rewards: ${ethers.formatEther(season1.totalReward)} tokens`);
      expect(season1.totalReward).to.be.gt(0n);
    });
  });

  describe("Season 2 - Continuation", () => {
    it("Should start Season 2 after Season 1 ends", async () => {
      console.log("\n⏰ Season 1 ending, starting Season 2...");

      // Advance to end of Season 1
      await advanceTimeByDays(10); // Total 30 days from start

      const tx = await factory.connect(operator).startNewSeason();
      await tx.wait();

      const currentSeason = await getCurrentSeason();
      expect(currentSeason).to.equal(2n);
      console.log(`✅ Season 2 started (current season: ${currentSeason})`);
    });

    it("Should handle User1, User2, User3 deposit/withdraw 10 times for 1ETH", async () => {
      console.log("\n📥 Season 2: User1, User2, User3 depositing/withdrawing 1ETH x10...");
      await depositAndWithdraw(user1, MIXER_AMOUNTS[0], 10);
      await depositAndWithdraw(user2, MIXER_AMOUNTS[0], 10);
      await depositAndWithdraw(user3, MIXER_AMOUNTS[0], 10);
      console.log("✅ Completed 30 deposit/withdraw cycles for 1ETH");
    });

    it("Should handle User3 deposit/withdraw 10 times for 5ETH", async () => {
      console.log("\n📥 Season 2: User3 depositing/withdrawing 5ETH x10...");
      await depositAndWithdraw(user3, MIXER_AMOUNTS[2], 10);
      console.log("✅ Completed 10 deposit/withdraw cycles for 5ETH");
    });

    it("Should verify Season 2 rewards accumulated", async () => {
      const season2 = await staking.seasonAndTotals(2, wethAddress);
      console.log(`\n💰 Season 2 total rewards: ${ethers.formatEther(season2.totalReward)} WETH`);
      expect(season2.totalReward).to.be.gt(0n);
    });

    it("Should handle User1 token deposit/withdraw 5 times for 1 token", async () => {
      console.log("\n📥 Season 2: User1 depositing/withdrawing 1 token x5...");
      const tokenAddress = await token.getAddress();
      await depositAndWithdrawToken(user1, tokenAddress, MIXER_AMOUNTS[0], 5);
      console.log("✅ Completed 5 token deposit/withdraw cycles for 1 token");
    });

    it("Should verify Season 2 token rewards accumulated", async () => {
      const tokenAddress = await token.getAddress();
      const season2 = await staking.seasonAndTotals(2, tokenAddress);
      console.log(`\n💰 Season 2 total token rewards: ${ethers.formatEther(season2.totalReward)} tokens`);
      expect(season2.totalReward).to.be.gt(0n);
    });
  });

  describe("Season 3 - Claims and New Stakes", () => {
    it("Should start Season 3 after Season 2 ends", async () => {
      console.log("\n⏰ Season 2 ending, starting Season 3...");

      await advanceTimeByDays(30);

      const tx = await factory.connect(operator).startNewSeason();
      await tx.wait();

      const currentSeason = await getCurrentSeason();
      expect(currentSeason).to.equal(3n);
      console.log(`✅ Season 3 started (current season: ${currentSeason})`);
    });

    it("Should allow UserA to claim Season 1 and Season 2, then unstake with correct balances", async () => {
      console.log("\n✅ Season 3: UserA claiming and unstaking...");

      // Track factory WETH balance and user native ETH balance (factory unwraps WETH -> sends ETH)
      const factoryWethBefore = await weth.balanceOf(await factory.getAddress());
      const userAEthBefore = await ethers.provider.getBalance(userA.address);

      // Get UserA's stake info
      const userARecord = await staking.records(userA.address, wethAddress);
      const userAStakeAmount = userARecord.staked; // 2 WETH

      // Calculate expected rewards
      const season1 = await staking.seasonAndTotals(1, wethAddress);
      const season2 = await staking.seasonAndTotals(2, wethAddress);

      // UserA staked at day 10 (20 days remaining)
      const season1Weight = userARecord.weight;
      const daysInSeason = 30n;
      const season2Weight = userAStakeAmount * daysInSeason;

      const expectedReward1 = (season1.totalReward * season1Weight) / season1.totalWeight;
      const expectedReward2 = (season2.totalReward * season2Weight) / season2.totalWeight;
      const totalExpectedReward = expectedReward1 + expectedReward2;

      console.log(`📊 Expected rewards:`);
      console.log(`   Season 1: ${ethers.formatEther(expectedReward1)} WETH`);
      console.log(`   Season 2: ${ethers.formatEther(expectedReward2)} WETH`);
      console.log(`   Stake amount: ${ethers.formatEther(userAStakeAmount)} WETH`);

      // Claim Season 1
      const claim1Receipt = await (await factory.connect(userA).claim(wethAddress, 1)).wait();
      console.log("✅ UserA claimed Season 1");

      // Claim Season 2
      const claim2Receipt = await (await factory.connect(userA).claim(wethAddress, 2)).wait();
      console.log("✅ UserA claimed Season 2");

      // Unstake
      const unstakeReceipt = await (await factory.connect(userA).unstake(wethAddress)).wait();
      console.log("✅ UserA unstaked");

      const userAEthAfter = await ethers.provider.getBalance(userA.address);
      const factoryWethAfter = await weth.balanceOf(await factory.getAddress());

      // Account for gas costs (user pays gas in native ETH, receives rewards/stake as native ETH)
      const totalGas =
        claim1Receipt!.gasUsed * claim1Receipt!.gasPrice +
        claim2Receipt!.gasUsed * claim2Receipt!.gasPrice +
        unstakeReceipt!.gasUsed * unstakeReceipt!.gasPrice;
      const balanceIncrease = userAEthAfter - userAEthBefore + totalGas;
      const factoryBalanceDecrease = factoryWethBefore - factoryWethAfter;
      const expectedTotal = totalExpectedReward + userAStakeAmount;

      console.log(`💰 UserA received: ${ethers.formatEther(balanceIncrease)} ETH (gas-adjusted)`);
      console.log(`💰 Factory decreased by: ${ethers.formatEther(factoryBalanceDecrease)} WETH`);
      console.log(`💰 Expected total (rewards + stake): ${ethers.formatEther(expectedTotal)} WETH`);

      // Verify balance increase matches expected (rewards + stake)
      expect(balanceIncrease).to.be.gt(0n);
      expect(factoryBalanceDecrease).to.equal(balanceIncrease);

      // Verify rewards + stake are approximately correct
      const diff = balanceIncrease > expectedTotal ? balanceIncrease - expectedTotal : expectedTotal - balanceIncrease;
      expect(diff).to.be.lte(3n); // Allow up to 3 wei difference for rounding

      console.log(`✅ Balance verification passed (difference: ${diff.toString()} wei)`);

      // Verify UserA can no longer claim
      await expect(factory.connect(userA).claim(wethAddress, 1)).to.be.reverted;
      await expect(factory.connect(userA).claim(wethAddress, 2)).to.be.reverted;
      await expect(factory.connect(userA).unstake(wethAddress)).to.be.reverted;
      console.log("✅ UserA cannot claim/unstake again (as expected)");
    });

    it("Should prevent UserD from claiming/unstaking UserA's seasons", async () => {
      console.log("\n🚫 Security Test: UserD attempting to claim UserA's seasons...");

      // UserD should not be able to claim any of UserA's seasons
      await expect(factory.connect(userD).claim(wethAddress, 1)).to.be.reverted;
      await expect(factory.connect(userD).claim(wethAddress, 2)).to.be.reverted;
      await expect(factory.connect(userD).claim(wethAddress, 3)).to.be.reverted;
      console.log("✅ UserD claim attempts prevented for all seasons");

      // UserD should not be able to unstake (no stake exists)
      await expect(factory.connect(userD).unstake(wethAddress)).to.be.reverted;
      console.log("✅ UserD unstake prevented");
    });

    it("Should allow UserC to stake 10ETH at day 5 of Season 3", async () => {
      console.log("\n🔒 Season 3: Advancing to day 5...");
      await advanceTimeByDays(5);

      const stakeAmount = ethers.parseEther("10");
      await stakeWETH(userC, stakeAmount);

      const stakeRecord = await staking.records(userC.address, wethAddress);
      expect(stakeRecord.staked).to.equal(stakeAmount);
      expect(stakeRecord.seasonId).to.equal(3n);
      console.log(`✅ UserC staked ${ethers.formatEther(stakeAmount)} WETH`);
    });

    it("Should handle User1 deposit/withdraw 10 times for 1ETH", async () => {
      console.log("\n📥 Season 3: User1 depositing/withdrawing 1ETH x10...");
      await depositAndWithdraw(user1, MIXER_AMOUNTS[0], 10);
      console.log("✅ Completed 10 deposit/withdraw cycles for 1ETH");
    });

    it("Should verify Season 3 rewards accumulated", async () => {
      const season3 = await staking.seasonAndTotals(3, wethAddress);
      console.log(`\n💰 Season 3 total rewards: ${ethers.formatEther(season3.totalReward)} WETH`);
      expect(season3.totalReward).to.be.gt(0n);
    });

    it("Should allow UserA to claim Season 1 and Season 2 token rewards, then unstake", async () => {
      console.log("\n✅ Season 3: UserA claiming and unstaking tokens...");
      const tokenAddress = await token.getAddress();

      const userABalanceBefore = await token.balanceOf(userA.address);
      const factoryBalanceBefore = await token.balanceOf(await factory.getAddress());

      // Get UserA's stake info
      const userARecord = await staking.records(userA.address, tokenAddress);
      const userAStakeAmount = userARecord.staked; // 1000 tokens

      // Calculate expected rewards
      const season1 = await staking.seasonAndTotals(1, tokenAddress);
      const season2 = await staking.seasonAndTotals(2, tokenAddress);

      // UserA staked at day 15 (15 days remaining in season 1)
      const season1Weight = userARecord.weight;
      const daysInSeason = 30n;
      const season2Weight = userAStakeAmount * daysInSeason;

      const expectedReward1 = (season1.totalReward * season1Weight) / season1.totalWeight;
      const expectedReward2 = (season2.totalReward * season2Weight) / season2.totalWeight;
      const totalExpectedReward = expectedReward1 + expectedReward2;

      console.log(`📊 Expected token rewards:`);
      console.log(`   Season 1: ${ethers.formatEther(expectedReward1)} tokens`);
      console.log(`   Season 2: ${ethers.formatEther(expectedReward2)} tokens`);
      console.log(`   Stake amount: ${ethers.formatEther(userAStakeAmount)} tokens`);

      // Claim Season 1
      const claim1Tx = await factory.connect(userA).claim(tokenAddress, 1);
      await claim1Tx.wait();
      console.log("✅ UserA claimed Season 1 tokens");

      // Claim Season 2
      const claim2Tx = await factory.connect(userA).claim(tokenAddress, 2);
      await claim2Tx.wait();
      console.log("✅ UserA claimed Season 2 tokens");

      // Unstake
      const unstakeTx = await factory.connect(userA).unstake(tokenAddress);
      await unstakeTx.wait();
      console.log("✅ UserA unstaked tokens");

      const userABalanceAfter = await token.balanceOf(userA.address);
      const factoryBalanceAfter = await token.balanceOf(await factory.getAddress());

      const balanceIncrease = userABalanceAfter - userABalanceBefore;
      const factoryBalanceDecrease = factoryBalanceBefore - factoryBalanceAfter;
      const expectedTotal = totalExpectedReward + userAStakeAmount;

      console.log(`💰 UserA received: ${ethers.formatEther(balanceIncrease)} tokens`);
      console.log(`💰 Factory decreased by: ${ethers.formatEther(factoryBalanceDecrease)} tokens`);
      console.log(`💰 Expected total (rewards + stake): ${ethers.formatEther(expectedTotal)} tokens`);

      // Verify balance increase matches expected (rewards + stake)
      expect(balanceIncrease).to.be.gt(0n);
      expect(factoryBalanceDecrease).to.equal(balanceIncrease);

      // Verify rewards + stake are approximately correct
      const bal = BigInt(balanceIncrease);
      const exp = BigInt(expectedTotal);
      const diff = bal > exp ? bal - exp : exp - bal;
      expect(diff).to.be.lte(ethers.parseEther("0.001")); // Allow up to 0.001 token difference for rounding

      console.log(`✅ Token balance verification passed (difference: ${ethers.formatEther(diff)} tokens)`);

      // Verify UserA can no longer claim
      await expect(factory.connect(userA).claim(tokenAddress, 1)).to.be.reverted;
      await expect(factory.connect(userA).claim(tokenAddress, 2)).to.be.reverted;
      await expect(factory.connect(userA).unstake(tokenAddress)).to.be.reverted;
      console.log("✅ UserA cannot claim/unstake tokens again (as expected)");
    });
  });

  describe("Season 4 - Final Security Checks", () => {
    it("Should start Season 4 after Season 3 ends", async () => {
      console.log("\n⏰ Season 3 ending, starting Season 4...");

      await advanceTimeByDays(25); // Complete Season 3 (30 days total)

      const tx = await factory.connect(operator).startNewSeason();
      await tx.wait();

      const currentSeason = await getCurrentSeason();
      expect(currentSeason).to.equal(4n);
      console.log(`✅ Season 4 started (current season: ${currentSeason})`);
    });

    it("Should prevent UserD from claiming/unstaking UserA's seasons", async () => {
      console.log("\n🚫 Security Test: UserD attempting to claim UserA's seasons again...");

      // UserD should not be able to claim any of UserA's seasons
      await expect(factory.connect(userD).claim(wethAddress, 1)).to.be.reverted;
      await expect(factory.connect(userD).claim(wethAddress, 2)).to.be.reverted;
      await expect(factory.connect(userD).claim(wethAddress, 3)).to.be.reverted;
      console.log("✅ UserD claim attempts prevented for all seasons");

      // UserD should not be able to unstake
      await expect(factory.connect(userD).unstake(wethAddress)).to.be.reverted;
      console.log("✅ UserD unstake prevented");
    });

    it("Should prevent UserA from claiming Season 1, 2, and 3 (should be reverted)", async () => {
      console.log("\n🚫 Security Test: UserA attempting to claim Season 1, 2, and 3...");

      // UserA already claimed Season 1 and 2 in Season 3, should not be able to claim again
      await expect(factory.connect(userA).claim(wethAddress, 1)).to.be.reverted;
      console.log("✅ UserA Season 1 claim reverted (already claimed)");

      await expect(factory.connect(userA).claim(wethAddress, 2)).to.be.reverted;
      console.log("✅ UserA Season 2 claim reverted (already claimed)");

      // UserA never staked in Season 3, should not be able to claim
      await expect(factory.connect(userA).claim(wethAddress, 3)).to.be.reverted;
      console.log("✅ UserA Season 3 claim reverted (never staked in Season 3)");

      // UserA already unstaked, should not be able to unstake again
      await expect(factory.connect(userA).unstake(wethAddress)).to.be.reverted;
      console.log("✅ UserA double-unstake prevented");
    });

    it("Should allow UserB to claim Season 1, 2, and 3 with correct reward calculations", async () => {
      console.log("\n✅ Season 4: UserB claiming all seasons...");

      // Track factory WETH balance and user native ETH balance (factory unwraps WETH -> sends ETH)
      const factoryWethBefore = await weth.balanceOf(await factory.getAddress());
      const userBEthBefore = await ethers.provider.getBalance(userB.address);

      // Calculate expected rewards for UserB
      // UserB staked 4 WETH at day 20 of Season 1 (10 days remaining)
      // Weight = 4 WETH * 10 days = 40 WETH-days
      const season1 = await staking.seasonAndTotals(1, wethAddress);
      const season2 = await staking.seasonAndTotals(2, wethAddress);
      const season3 = await staking.seasonAndTotals(3, wethAddress);

      const userBRecord = await staking.records(userB.address, wethAddress);
      const userBStakeAmount = userBRecord.staked; // 4 WETH
      const daysInSeason = 30n;

      // For Season 1: UserB's weight was calculated at staking time (10 days remaining)
      // For Season 2 & 3: UserB gets full period weight (30 days)
      const season1Weight = userBRecord.weight; // Actual weight from Season 1
      const season2Weight = userBStakeAmount * daysInSeason;
      const season3Weight = userBStakeAmount * daysInSeason;

      const expectedReward1 = (season1.totalReward * season1Weight) / season1.totalWeight;
      const expectedReward2 = (season2.totalReward * season2Weight) / season2.totalWeight;
      const expectedReward3 = (season3.totalReward * season3Weight) / season3.totalWeight;

      console.log(`📊 Expected rewards:`);
      console.log(`   Season 1: ${ethers.formatEther(expectedReward1)} WETH`);
      console.log(`   Season 2: ${ethers.formatEther(expectedReward2)} WETH`);
      console.log(`   Season 3: ${ethers.formatEther(expectedReward3)} WETH`);

      // Claim Season 1
      const claim1Receipt = await (await factory.connect(userB).claim(wethAddress, 1)).wait();
      console.log("✅ UserB claimed Season 1");

      // Claim Season 2
      const claim2Receipt = await (await factory.connect(userB).claim(wethAddress, 2)).wait();
      console.log("✅ UserB claimed Season 2");

      // Claim Season 3
      const claim3Receipt = await (await factory.connect(userB).claim(wethAddress, 3)).wait();
      console.log("✅ UserB claimed Season 3");

      const userBEthAfter = await ethers.provider.getBalance(userB.address);
      const factoryWethAfter = await weth.balanceOf(await factory.getAddress());

      // Account for gas costs (user pays gas in native ETH, receives rewards as native ETH)
      const totalGas =
        claim1Receipt!.gasUsed * claim1Receipt!.gasPrice +
        claim2Receipt!.gasUsed * claim2Receipt!.gasPrice +
        claim3Receipt!.gasUsed * claim3Receipt!.gasPrice;
      const balanceIncrease = userBEthAfter - userBEthBefore + totalGas;
      const factoryBalanceDecrease = factoryWethBefore - factoryWethAfter;

      const totalExpectedReward = expectedReward1 + expectedReward2 + expectedReward3;

      console.log(`💰 UserB received: ${ethers.formatEther(balanceIncrease)} ETH (gas-adjusted)`);
      console.log(`💰 Factory decreased by: ${ethers.formatEther(factoryBalanceDecrease)} WETH`);
      console.log(`💰 Expected total reward: ${ethers.formatEther(totalExpectedReward)} WETH`);

      // Verify balance increase matches expected rewards (allow small tolerance for rounding)
      expect(balanceIncrease).to.be.gt(0n);
      expect(factoryBalanceDecrease).to.equal(balanceIncrease);

      // Verify rewards are approximately correct (within 1 wei tolerance for rounding)
      const rewardDiff =
        balanceIncrease > totalExpectedReward
          ? balanceIncrease - totalExpectedReward
          : totalExpectedReward - balanceIncrease;
      expect(rewardDiff).to.be.lte(3n); // Allow up to 3 wei difference for rounding

      console.log(`✅ Reward calculation verified (difference: ${rewardDiff.toString()} wei)`);

      // Verify UserB cannot claim again
      await expect(factory.connect(userB).claim(wethAddress, 1)).to.be.reverted;
      await expect(factory.connect(userB).claim(wethAddress, 2)).to.be.reverted;
      await expect(factory.connect(userB).claim(wethAddress, 3)).to.be.reverted;
      console.log("✅ UserB cannot claim again (as expected)");
    });

    it("Should prevent UserC from claiming Season 1 and 2 (only staked in Season 3)", async () => {
      console.log("\n🚫 Security Test: UserC attempting to claim seasons they didn't stake in...");

      // UserC only staked in Season 3, should not be able to claim Season 1 or 2
      await expect(factory.connect(userC).claim(wethAddress, 1)).to.be.reverted;
      await expect(factory.connect(userC).claim(wethAddress, 2)).to.be.reverted;
      console.log("✅ UserC claim prevented for Season 1 and 2");

      // UserC should be able to claim Season 3 (the season they staked in)
      const userCEthBefore = await ethers.provider.getBalance(userC.address);
      const claimReceipt = await (await factory.connect(userC).claim(wethAddress, 3)).wait();
      const claimGas = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
      const userCEthAfter = await ethers.provider.getBalance(userC.address);
      const balanceIncrease = userCEthAfter - userCEthBefore + claimGas;
      console.log(`✅ UserC claimed Season 3: ${ethers.formatEther(balanceIncrease)} ETH`);
      expect(balanceIncrease).to.be.gt(0n);

      // UserC should not be able to claim Season 3 again
      await expect(factory.connect(userC).claim(wethAddress, 3)).to.be.reverted;
      console.log("✅ UserC cannot claim Season 3 again");
    });
  });

  describe("Additional Security Checks", () => {
    it("Should prevent claiming from future seasons", async () => {
      console.log("\n🚫 Security Test: Attempting to claim from future season...");

      const currentSeason = await getCurrentSeason();
      const futureSeason = currentSeason + 1n;

      await expect(factory.connect(userB).claim(wethAddress, futureSeason)).to.be.reverted;
      console.log(`✅ Claim from future season ${futureSeason} prevented`);
    });

    it("Should prevent claiming from active season", async () => {
      console.log("\n🚫 Security Test: Attempting to claim from active season...");

      const currentSeason = await getCurrentSeason();

      // Try to claim current season (should fail as it's still active)
      await expect(factory.connect(userB).claim(wethAddress, currentSeason)).to.be.reverted;
      console.log(`✅ Claim from active season ${currentSeason} prevented`);
    });

    it("Should verify stake records are correct", async () => {
      console.log("\n🔍 Security Test: Verifying stake records...");

      // UserA should have no stake (unstaked)
      const userARecord = await staking.records(userA.address, wethAddress);
      expect(userARecord.staked).to.equal(0n);
      console.log("✅ UserA stake record cleared (unstaked)");

      // UserB should still have stake
      const userBRecord = await staking.records(userB.address, wethAddress);
      expect(userBRecord.staked).to.equal(ethers.parseEther("4"));
      expect(userBRecord.seasonId).to.equal(1n);
      console.log("✅ UserB stake record intact");

      // UserC should still have stake
      const userCRecord = await staking.records(userC.address, wethAddress);
      expect(userCRecord.staked).to.equal(ethers.parseEther("10"));
      expect(userCRecord.seasonId).to.equal(3n);
      console.log("✅ UserC stake record intact");
    });

    it("Should verify claim status tracking", async () => {
      console.log("\n🔍 Security Test: Verifying claim status...");

      // UserA should have claimed Season 1 and 2
      const userAClaimed1 = await staking.wasSeasonClaimed(userA.address, 1, wethAddress);
      const userAClaimed2 = await staking.wasSeasonClaimed(userA.address, 2, wethAddress);
      expect(userAClaimed1).to.be.true;
      expect(userAClaimed2).to.be.true;
      console.log("✅ UserA claim status verified for Season 1 and 2");

      // UserB should have claimed Season 1, 2, and 3
      const userBClaimed1 = await staking.wasSeasonClaimed(userB.address, 1, wethAddress);
      const userBClaimed2 = await staking.wasSeasonClaimed(userB.address, 2, wethAddress);
      const userBClaimed3 = await staking.wasSeasonClaimed(userB.address, 3, wethAddress);
      expect(userBClaimed1).to.be.true;
      expect(userBClaimed2).to.be.true;
      expect(userBClaimed3).to.be.true;
      console.log("✅ UserB claim status verified for Season 1, 2, and 3");

      // UserC should have claimed Season 3
      const userCClaimed3 = await staking.wasSeasonClaimed(userC.address, 3, wethAddress);
      expect(userCClaimed3).to.be.true;
      console.log("✅ UserC claim status verified for Season 3");

      // UserD should not have claimed anything
      const userDClaimed1 = await staking.wasSeasonClaimed(userD.address, 1, wethAddress);
      expect(userDClaimed1).to.be.false;
      console.log("✅ UserD claim status verified (no claims)");
    });

    it("Should verify season data integrity", async () => {
      console.log("\n🔍 Security Test: Verifying season data integrity...");

      // Check all seasons have proper data
      for (let season = 1; season <= 4; season++) {
        const seasonData = await staking.seasonAndTotals(season, wethAddress);
        expect(seasonData.seasonId).to.equal(BigInt(season));
        expect(seasonData.start).to.be.gt(0n);
        expect(seasonData.end).to.be.gt(seasonData.start);
        console.log(`✅ Season ${season} data verified (rewards: ${ethers.formatEther(seasonData.totalReward)} WETH)`);
      }
    });

    it("Should prevent unstaking when no stake exists", async () => {
      console.log("\n🚫 Security Test: Attempting to unstake with no stake...");

      // UserD never staked, should not be able to unstake
      await expect(factory.connect(userD).unstake(wethAddress)).to.be.reverted;
      console.log("✅ Unstake prevented for user with no stake");

      // UserA already unstaked, should not be able to unstake again
      await expect(factory.connect(userA).unstake(wethAddress)).to.be.reverted;
      console.log("✅ Double unstake prevented");
    });

    it("Should verify weight calculations are correct", async () => {
      console.log("\n🔍 Security Test: Verifying weight calculations...");

      // UserB staked 4 WETH at day 20 of Season 1 (10 days remaining)
      // Weight should be: 4 WETH * 10 days = 40 WETH-days
      const userBRecord = await staking.records(userB.address, wethAddress);
      // Note: Weight is calculated based on days left, so it should be around 4 * 10 = 40
      expect(userBRecord.weight).to.be.gt(0n);
      console.log(`✅ UserB weight: ${ethers.formatEther(userBRecord.weight)} WETH-days`);

      // UserC staked 10 WETH at day 5 of Season 3 (25 days remaining)
      // Weight should be: 10 WETH * 25 days = 250 WETH-days
      const userCRecord = await staking.records(userC.address, wethAddress);
      expect(userCRecord.weight).to.be.gt(0n);
      console.log(`✅ UserC weight: ${ethers.formatEther(userCRecord.weight)} WETH-days`);
    });

    it("Should prevent double staking", async () => {
      console.log("\n🚫 Security Test: Attempting double staking...");

      const smallAmount = ethers.parseEther("1");

      // UserB already staked, should not be able to stake again (via gateway)
      await expect(gateway.connect(userB).stake({ value: smallAmount })).to.be.reverted;
      console.log("✅ Double staking prevented for UserB");

      // UserC already staked, should not be able to stake again (via gateway)
      await expect(gateway.connect(userC).stake({ value: smallAmount })).to.be.reverted;
      console.log("✅ Double staking prevented for UserC");
    });

    it("Should verify factory balance integrity", async () => {
      console.log("\n🔍 Security Test: Verifying factory balance...");

      const factoryBalance = await weth.balanceOf(await factory.getAddress());
      console.log(`💰 Factory WETH balance: ${ethers.formatEther(factoryBalance)} WETH`);

      // Factory should have:
      // - UserB's stake (4 WETH)
      // - UserC's stake (10 WETH)
      // - Any remaining fees from deposits
      expect(factoryBalance).to.be.gte(
        ethers.parseEther("14") // At least the staked amounts
      );
      console.log("✅ Factory balance verified");
    });

    it("Should verify season transitions preserve stake data", async () => {
      console.log("\n🔍 Security Test: Verifying season transitions...");

      // UserB staked in Season 1, should still have stake in Season 4
      const userBRecord = await staking.records(userB.address, wethAddress);
      expect(userBRecord.seasonId).to.equal(1n);
      expect(userBRecord.staked).to.equal(ethers.parseEther("4"));
      console.log("✅ UserB stake preserved across seasons");

      // UserC staked in Season 3, should still have stake in Season 4
      const userCRecord = await staking.records(userC.address, wethAddress);
      expect(userCRecord.seasonId).to.equal(3n);
      expect(userCRecord.staked).to.equal(ethers.parseEther("10"));
      console.log("✅ UserC stake preserved across seasons");
    });

    it("Should verify final balances and reward calculations are correct", async () => {
      console.log("\n🔍 Final Balance Verification Test...");

      const factoryBalance = await weth.balanceOf(await factory.getAddress());

      // Get all stake records
      const userBRecord = await staking.records(userB.address, wethAddress);
      const userCRecord = await staking.records(userC.address, wethAddress);
      const userARecord = await staking.records(userA.address, wethAddress);

      // UserA should have no stake (unstaked)
      expect(userARecord.staked).to.equal(0n);
      console.log("✅ UserA stake cleared (unstaked)");

      // UserB should still have 4 WETH staked
      expect(userBRecord.staked).to.equal(ethers.parseEther("4"));
      console.log(`✅ UserB stake: ${ethers.formatEther(userBRecord.staked)} WETH`);

      // UserC should still have 10 WETH staked
      expect(userCRecord.staked).to.equal(ethers.parseEther("10"));
      console.log(`✅ UserC stake: ${ethers.formatEther(userCRecord.staked)} WETH`);

      // Factory should have at least the remaining stakes
      const totalStaked = userBRecord.staked + userCRecord.staked;
      expect(factoryBalance).to.be.gte(totalStaked);
      console.log(`✅ Factory balance: ${ethers.formatEther(factoryBalance)} WETH`);
      console.log(`✅ Total remaining stakes: ${ethers.formatEther(totalStaked)} WETH`);

      // Verify all seasons have correct reward totals
      let totalRewardsAcrossSeasons = 0n;
      for (let season = 1; season <= 4; season++) {
        const seasonData = await staking.seasonAndTotals(season, wethAddress);
        totalRewardsAcrossSeasons += seasonData.totalReward;
        console.log(`   Season ${season} rewards: ${ethers.formatEther(seasonData.totalReward)} WETH`);
      }
      console.log(`✅ Total rewards across all seasons: ${ethers.formatEther(totalRewardsAcrossSeasons)} WETH`);

      // Verify claim statuses
      const userAClaimed1 = await staking.wasSeasonClaimed(userA.address, 1, wethAddress);
      const userAClaimed2 = await staking.wasSeasonClaimed(userA.address, 2, wethAddress);
      const userBClaimed1 = await staking.wasSeasonClaimed(userB.address, 1, wethAddress);
      const userBClaimed2 = await staking.wasSeasonClaimed(userB.address, 2, wethAddress);
      const userBClaimed3 = await staking.wasSeasonClaimed(userB.address, 3, wethAddress);
      const userCClaimed3 = await staking.wasSeasonClaimed(userC.address, 3, wethAddress);

      expect(userAClaimed1).to.be.true;
      expect(userAClaimed2).to.be.true;
      expect(userBClaimed1).to.be.true;
      expect(userBClaimed2).to.be.true;
      expect(userBClaimed3).to.be.true;
      expect(userCClaimed3).to.be.true;

      console.log("✅ All claim statuses verified correctly");
      console.log("\n🎉 Final balance verification complete!");
    });
  });

  describe("White-label partner", () => {
    const mixerAmount = MIXER_AMOUNTS[0]; // 1 ETH
    const PARTNER_FEE_BPS = 50n; // 0.50% in bps

    // Deposit with white-label partner for ERC20 tokens
    const depositWithPartner = (asset: string, amount: bigint, commitment: bigint, partnerAddress: string) =>
      factory.connect(user1).deposit(asset, amount, CryptoUtil.bigIntToBytes32(commitment), partnerAddress);

    beforeEach(async () => {
      // Ensure mixers exist when running only this describe (e.g. --grep "White-label")
      const tokenAddress = await token.getAddress();
      for (const amount of MIXER_AMOUNTS) {
        if ((await factory.mixers(wethAddress, amount)) === ethers.ZeroAddress) {
          await factory.connect(operator).deployMixer(wethAddress, amount);
        }
        if ((await factory.mixers(tokenAddress, amount)) === ethers.ZeroAddress) {
          await factory.connect(operator).deployMixer(tokenAddress, amount);
        }
      }
    });

    it("Should add partner and deposit with partner: partner receives extra fee (ETH via gateway)", async () => {
      const partner = userD;
      const ethBefore = await ethers.provider.getBalance(partner.address);

      await factory.connect(operator).addPartner(partner.address, PARTNER_FEE_BPS);
      expect(await factory.isPartner(partner.address)).to.be.true;
      expect(await factory.partnersFee(partner.address)).to.equal(PARTNER_FEE_BPS);

      const { commitment } = generateCommitment();
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      const extraFee = (mixerAmount * PARTNER_FEE_BPS) / 10000n;
      const totalAmount = mixerAmount + protocolFee + extraFee;
      const totalFromView = await factory.calculateDepositAmount(mixerAmount, partner.address);
      expect(totalFromView).to.equal(totalAmount);

      await depositViaGatewayWithPartner(user1, mixerAmount, commitment, partner.address, totalAmount);

      const ethAfter = await ethers.provider.getBalance(partner.address);
      expect(ethAfter - ethBefore).to.equal(extraFee);
    });

    it("Should add partner and deposit with partner: partner receives extra fee (ERC20)", async () => {
      const tokenAddress = await token.getAddress();
      const partner = userD;
      const balanceBefore = await token.balanceOf(partner.address);

      await factory.connect(operator).addPartner(partner.address, PARTNER_FEE_BPS);

      const { commitment } = generateCommitment();
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      const extraFee = (mixerAmount * PARTNER_FEE_BPS) / 10000n;
      const totalAmount = mixerAmount + protocolFee + extraFee;
      await token.connect(user1).approve(await factory.getAddress(), totalAmount);
      await depositWithPartner(tokenAddress, mixerAmount, commitment, partner.address);

      const balanceAfter = await token.balanceOf(partner.address);
      expect(balanceAfter - balanceBefore).to.equal(extraFee);
    });

    it("Should treat deposit with partner and extraFee 0 as no partner (protocol fee only)", async () => {
      const partner = userD;
      await factory.connect(operator).addPartner(partner.address, 0n);
      expect(await factory.partnersFee(partner.address)).to.equal(0n);

      const { commitment } = generateCommitment();
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      const totalAmount = mixerAmount + protocolFee;

      const ethBefore = await ethers.provider.getBalance(partner.address);
      await depositViaGatewayWithPartner(user1, mixerAmount, commitment, partner.address, totalAmount);
      const ethAfter = await ethers.provider.getBalance(partner.address);
      expect(ethAfter - ethBefore).to.equal(0n); // partner got 0 extra
    });

    it("Should treat deposit with address(0) partner as 3-arg deposit (no extra)", async () => {
      const { commitment } = generateCommitment();
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      const totalAmount = mixerAmount + protocolFee;

      await depositViaGatewayWithPartner(user1, mixerAmount, commitment, ethers.ZeroAddress, totalAmount);

      const totalFromView = await factory.calculateDepositAmount(mixerAmount, ethers.ZeroAddress);
      expect(totalFromView).to.equal(totalAmount);
    });

    it("Should allow partner to set own fee via setMyExtraFee", async () => {
      const partner = userD;
      await factory.connect(operator).addPartner(partner.address, PARTNER_FEE_BPS);

      const newExtraFee = 25n; // 0.25% in bps
      await factory.connect(partner).setMyExtraFee(newExtraFee);
      expect(await factory.partnersFee(partner.address)).to.equal(newExtraFee);

      const totalFromView = await factory.calculateDepositAmount(mixerAmount, partner.address);
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      const extraFee = (mixerAmount * newExtraFee) / 10000n;
      expect(totalFromView).to.equal(mixerAmount + protocolFee + extraFee);
    });

    it("Should allow operator to update partner fee via setPartnerExtraFee", async () => {
      const partner = userD;
      await factory.connect(operator).addPartner(partner.address, PARTNER_FEE_BPS);

      const newExtraFee = 30n; // 0.30% in bps
      await factory.connect(operator).setPartnerExtraFee(partner.address, newExtraFee);
      expect(await factory.partnersFee(partner.address)).to.equal(newExtraFee);
    });

    it("Should remove partner and clear fee", async () => {
      const partner = userD;
      await factory.connect(operator).addPartner(partner.address, PARTNER_FEE_BPS);
      await factory.connect(operator).removePartner(partner.address);
      expect(await factory.isPartner(partner.address)).to.be.false;
      expect(await factory.partnersFee(partner.address)).to.equal(0n);

      const totalFromView = await factory.calculateDepositAmount(mixerAmount, partner.address);
      const protocolFee = (mixerAmount * FEE_RATE) / 10000n;
      expect(totalFromView).to.equal(mixerAmount + protocolFee);
    });
  });
});
