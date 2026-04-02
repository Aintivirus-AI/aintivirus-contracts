import { ethers } from "hardhat";
import hre from "hardhat";

async function main() {
  const [deployer] = await ethers.getSigners();

  console.log("Deploying contracts with the account:", deployer.address);
  console.log("Account balance:", (await ethers.provider.getBalance(deployer.address)).toString());

  // Configuration
  const FEE_RATE = 25n; // 0.25% in basis points (25 / 10000)
  const TOKEN_NAME = process.env.TOKEN_NAME || "AintiVirus";
  const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || "AINTI";
  const EXISTING_TOKEN_ADDRESS = process.env.TOKEN_ADDRESS;

  // Use existing token or deploy new one
  let tokenAddress: string;
  if (EXISTING_TOKEN_ADDRESS) {
    console.log("\n📦 Using existing token at:", EXISTING_TOKEN_ADDRESS);
    tokenAddress = EXISTING_TOKEN_ADDRESS;

    // Verify the token contract exists and is valid
    const code = await ethers.provider.getCode(tokenAddress);
    if (code === "0x") {
      throw new Error(`No contract found at token address: ${tokenAddress}`);
    }
    console.log("✅ Token contract verified");
  } else {
    // Deploy Token
    console.log("\n📦 Deploying Token token...");
    const TokenFactory = await ethers.getContractFactory("Token");
    const token = await TokenFactory.deploy(TOKEN_NAME, TOKEN_SYMBOL);
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
    console.log("✅ Token deployed at:", tokenAddress);
  }

  // Deploy Poseidon
  // Note: The Poseidon library has a public function, so Hardhat can deploy it as a contract
  console.log("\n🔐 Deploying Poseidon hasher...");
  const PoseidonFactory = await ethers.getContractFactory("Poseidon");
  const poseidon = await PoseidonFactory.deploy();
  await poseidon.waitForDeployment();
  const poseidonAddress = await poseidon.getAddress();
  console.log("✅ Poseidon deployed at:", poseidonAddress);

  // Deploy Verifier
  console.log("\n✅ Deploying Groth16Verifier...");
  const VerifierFactory = await ethers.getContractFactory("Groth16Verifier");
  const verifier = await VerifierFactory.deploy();
  await verifier.waitForDeployment();
  const verifierAddress = await verifier.getAddress();
  console.log("✅ Verifier deployed at:", verifierAddress);

  // WETH: use existing (e.g. mainnet/testnet canonical WETH) or deploy mock for local/test (Factory needs it in constructor)
  const EXISTING_WETH_ADDRESS = process.env.WETH_ADDRESS;
  let wethAddress: string;
  if (EXISTING_WETH_ADDRESS) {
    console.log("\n💧 Using existing WETH at:", EXISTING_WETH_ADDRESS);
    const wethCode = await ethers.provider.getCode(EXISTING_WETH_ADDRESS);
    if (wethCode === "0x") {
      throw new Error(`No contract found at WETH address: ${EXISTING_WETH_ADDRESS}`);
    }
    wethAddress = EXISTING_WETH_ADDRESS;
    console.log("✅ WETH contract verified");
  } else {
    console.log("\n💧 Deploying WETH9Mock...");
    const WETH9MockFactory = await ethers.getContractFactory("WETH9Mock");
    const weth = await WETH9MockFactory.deploy();
    await weth.waitForDeployment();
    wethAddress = await weth.getAddress();
    console.log("✅ WETH9Mock deployed at:", wethAddress);
  }

  // Deploy Factory (constructor: weth, verifier, hasher, feeBps, feeCollector, rewardsShareBps)
  const ADMIN_WALLET = process.env.ADMIN_WALLET || deployer.address;
  const REWARD_POOL_SHARE_BPS = process.env.REWARD_POOL_SHARE_BPS ? BigInt(process.env.REWARD_POOL_SHARE_BPS) : 5000n; // 50%
  console.log("\n🏭 Deploying AintiVirusFactory...");
  const FactoryFactory = await ethers.getContractFactory("AintiVirusFactory");
  const factory = await FactoryFactory.deploy(
    wethAddress,
    verifierAddress,
    poseidonAddress,
    FEE_RATE,
    ADMIN_WALLET,
    REWARD_POOL_SHARE_BPS
  );
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  console.log("✅ Factory deployed at:", factoryAddress);

  // Get staking contract address (Factory deploys it in constructor)
  const stakingAddressRaw = await factory.staking();
  const stakingAddress =
    typeof stakingAddressRaw === "string" ? stakingAddressRaw : (stakingAddressRaw as { target: string }).target;
  console.log("✅ Staking contract deployed at:", stakingAddress);

  // Deploy Payment contract and set on Factory
  const PAYMENT_TREASURY = process.env.PAYMENT_TREASURY || ADMIN_WALLET;
  console.log("\n💳 Deploying AintiVirusPayment...");
  const PaymentFactory = await ethers.getContractFactory("AintiVirusPayment");
  const payment = await PaymentFactory.deploy(PAYMENT_TREASURY);
  await payment.waitForDeployment();
  const paymentAddress = await payment.getAddress();
  console.log("✅ Payment deployed at:", paymentAddress);

  console.log("🔗 Setting payment contract on Factory...");
  const setPaymentTx = await factory.setPayment(paymentAddress);
  await setPaymentTx.wait();
  console.log("✅ Factory payment contract set");

  // Deploy WETHGateway (deposit/stake native ETH via WETH)
  console.log("\n🌉 Deploying WETHGateway...");
  const WETHGatewayFactory = await ethers.getContractFactory("WETHGateway");
  const wethGateway = await WETHGatewayFactory.deploy(factoryAddress, wethAddress);
  await wethGateway.waitForDeployment();
  const wethGatewayAddress = await wethGateway.getAddress();
  console.log("✅ WETHGateway deployed at:", wethGatewayAddress);

  // Optionally add project token to payment allow list (for gift card payments in token)
  try {
    const allowed = await payment.allowedTokens(tokenAddress);
    if (!allowed) {
      const addTx = await payment.updateAllowedToken(tokenAddress, true);
      await addTx.wait();
      console.log(`✅ Token ${TOKEN_SYMBOL} added to payment allow list`);
    } else {
      console.log(`✅ Token ${TOKEN_SYMBOL} already allowed for payments`);
    }
  } catch (err: any) {
    console.log("⚠️  Could not add token to payment allow list:", err.message);
  }

  // Summary
  console.log("\n" + "=".repeat(60));
  console.log("📋 DEPLOYMENT SUMMARY");
  console.log("=".repeat(60));
  console.log(`Token (${TOKEN_SYMBOL}):     ${tokenAddress}${EXISTING_TOKEN_ADDRESS ? " (existing)" : ""}`);
  console.log(`Poseidon:                   ${poseidonAddress}`);
  console.log(`Verifier:                   ${verifierAddress}`);
  console.log(`Factory:                    ${factoryAddress}`);
  console.log(`Staking:                    ${stakingAddress}`);
  console.log(`Payment:                    ${paymentAddress}`);
  console.log(`WETH:                       ${wethAddress}${EXISTING_WETH_ADDRESS ? " (existing)" : " (WETH9Mock)"}`);
  console.log(`WETHGateway:                ${wethGatewayAddress}`);
  console.log(`Fee Rate:                   ${FEE_RATE} bps (${Number(FEE_RATE) / 100}%)`);
  console.log(`Admin Wallet:               ${ADMIN_WALLET}`);
  console.log(`Payment Treasury:            ${PAYMENT_TREASURY}`);
  console.log(`Reward Pool Share:          ${REWARD_POOL_SHARE_BPS} bps (${Number(REWARD_POOL_SHARE_BPS) / 100}%)`);
  console.log("=".repeat(60));

  // Optional: Deploy mixers if specified
  const deployMixers = process.env.DEPLOY_MIXERS === "true";
  if (deployMixers) {
    console.log("\n🔧 Deploying mixers...");
    const operator = deployer; // In production, use a separate operator account

    // Check if deployer has OPERATOR_ROLE
    const OPERATOR_ROLE = await factory.OPERATOR_ROLE();
    const hasRole = await factory.hasRole(OPERATOR_ROLE, deployer.address);

    if (!hasRole) {
      console.log("⚠️  Deployer doesn't have OPERATOR_ROLE. Skipping mixer deployment.");
      console.log("   Grant OPERATOR_ROLE to an address and deploy mixers separately.");
    } else {
      const mixerAmounts = process.env.MIXER_AMOUNTS
        ? process.env.MIXER_AMOUNTS.split(",").map((amt) => ethers.parseEther(amt.trim()))
        : [ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("5")];

      // Deploy mixers for WETH (deposits go via WETHGateway -> WETH)
      for (const amount of mixerAmounts) {
        try {
          const tx = await factory.connect(operator).deployMixer(wethAddress, amount);
          await tx.wait();
          const mixerAddress = await factory.mixers(wethAddress, amount);
          console.log(`✅ Mixer deployed for ${ethers.formatEther(amount)} WETH: ${mixerAddress}`);
        } catch (error: any) {
          console.error(`❌ Failed to deploy mixer for ${ethers.formatEther(amount)} WETH:`, error.message);
        }
      }
    }
  }

  // Contract Verification
  const shouldVerify = process.env.ETHERSCAN_API_KEY && process.env.VERIFY_CONTRACTS !== "false";

  if (shouldVerify) {
    console.log("\n🔍 Verifying contracts on Etherscan...");

    // Wait a bit for Etherscan to index the contracts
    console.log("⏳ Waiting for block confirmations...");
    await new Promise((resolve) => setTimeout(resolve, 20000)); // 20 seconds

    // Verify Poseidon (no constructor args)
    try {
      console.log("\n🔍 Verifying Poseidon...");
      await hre.run("verify:verify", {
        address: poseidonAddress,
        constructorArguments: []
      });
      console.log("✅ Poseidon verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ Poseidon already verified");
      } else {
        console.log(`⚠️  Poseidon verification failed: ${error.message}`);
      }
    }

    // Verify Verifier (no constructor args)
    try {
      console.log("\n🔍 Verifying Groth16Verifier...");
      await hre.run("verify:verify", {
        address: verifierAddress,
        constructorArguments: []
      });
      console.log("✅ Verifier verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ Verifier already verified");
      } else {
        console.log(`⚠️  Verifier verification failed: ${error.message}`);
      }
    }

    // Verify Token (only if we deployed it, not if using existing)
    if (!EXISTING_TOKEN_ADDRESS) {
      try {
        console.log("\n🔍 Verifying Token...");
        await hre.run("verify:verify", {
          address: tokenAddress,
          constructorArguments: [TOKEN_NAME, TOKEN_SYMBOL]
        });
        console.log("✅ Token verified");
      } catch (error: any) {
        if (error.message.includes("Already Verified")) {
          console.log("✅ Token already verified");
        } else {
          console.log(`⚠️  Token verification failed: ${error.message}`);
        }
      }
    }

    // Verify Factory (constructor: weth, verifier, hasher, feeBps, feeCollector, rewardsShareBps)
    try {
      console.log("\n🔍 Verifying AintiVirusFactory...");
      await hre.run("verify:verify", {
        address: factoryAddress,
        constructorArguments: [
          wethAddress,
          verifierAddress,
          poseidonAddress,
          FEE_RATE,
          ADMIN_WALLET,
          REWARD_POOL_SHARE_BPS
        ]
      });
      console.log("✅ Factory verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ Factory already verified");
      } else {
        console.log(`⚠️  Factory verification failed: ${error.message}`);
      }
    }

    // Verify Staking (deployed by Factory, constructor takes Factory address)
    try {
      console.log("\n🔍 Verifying AintiVirusStaking...");
      await hre.run("verify:verify", {
        address: stakingAddress,
        constructorArguments: [factoryAddress]
      });
      console.log("✅ Staking verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ Staking already verified");
      } else {
        console.log(`⚠️  Staking verification failed: ${error.message}`);
      }
    }

    // Verify Payment (constructor: treasury wallet)
    try {
      console.log("\n🔍 Verifying AintiVirusPayment...");
      await hre.run("verify:verify", {
        address: paymentAddress,
        constructorArguments: [PAYMENT_TREASURY]
      });
      console.log("✅ Payment verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ Payment already verified");
      } else {
        console.log(`⚠️  Payment verification failed: ${error.message}`);
      }
    }

    // Verify WETH9Mock (only if we deployed it)
    if (!EXISTING_WETH_ADDRESS) {
      try {
        console.log("\n🔍 Verifying WETH9Mock...");
        await hre.run("verify:verify", {
          address: wethAddress,
          constructorArguments: []
        });
        console.log("✅ WETH9Mock verified");
      } catch (error: any) {
        if (error.message.includes("Already Verified")) {
          console.log("✅ WETH9Mock already verified");
        } else {
          console.log(`⚠️  WETH9Mock verification failed: ${error.message}`);
        }
      }
    }

    // Verify WETHGateway (constructor: factory, weth)
    try {
      console.log("\n🔍 Verifying WETHGateway...");
      await hre.run("verify:verify", {
        address: wethGatewayAddress,
        constructorArguments: [factoryAddress, wethAddress]
      });
      console.log("✅ WETHGateway verified");
    } catch (error: any) {
      if (error.message.includes("Already Verified")) {
        console.log("✅ WETHGateway already verified");
      } else {
        console.log(`⚠️  WETHGateway verification failed: ${error.message}`);
      }
    }

    console.log("\n✅ Verification process complete!");
  } else {
    if (!process.env.ETHERSCAN_API_KEY) {
      console.log("\n⚠️  Skipping verification: ETHERSCAN_API_KEY not set");
    } else {
      console.log("\n⚠️  Skipping verification: VERIFY_CONTRACTS=false");
    }
  }

  console.log("\n✨ Deployment complete!");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
