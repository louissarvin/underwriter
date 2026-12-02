-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "nonce" TEXT,
    "siwsInput" JSONB,
    "lastSignIn" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErrorLog" (
    "id" TEXT NOT NULL,
    "errorCode" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "stack" TEXT,
    "context" TEXT,
    "userId" TEXT,
    "method" TEXT,
    "path" TEXT,
    "userAgent" TEXT,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErrorLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ObLoan" (
    "pubkey" TEXT NOT NULL,
    "lender" TEXT NOT NULL,
    "borrower" TEXT NOT NULL,
    "taker" TEXT NOT NULL,
    "offer" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "loanType" TEXT NOT NULL,
    "principalMint" TEXT NOT NULL,
    "principalDec" INTEGER,
    "collateralKind" TEXT NOT NULL,
    "collateralMint" TEXT,
    "collateralDec" INTEGER,
    "collateralAmt" DECIMAL(38,0) NOT NULL,
    "principalAmt" DECIMAL(38,0) NOT NULL,
    "interestAmt" DECIMAL(38,0) NOT NULL,
    "repaidPrincipal" DECIMAL(38,0) NOT NULL,
    "apyBps" INTEGER NOT NULL,
    "durationS" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiredAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "extensionCount" INTEGER NOT NULL,
    "extendable" BOOLEAN NOT NULL,
    "priceAtOpen" DOUBLE PRECISION,
    "ltvAtOpen" DOUBLE PRECISION,
    "priceAtExpiry" DOUBLE PRECISION,
    "priceSource" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ObLoan_pkey" PRIMARY KEY ("pubkey")
);

-- CreateTable
CREATE TABLE "ObOffer" (
    "pubkey" TEXT NOT NULL,
    "creator" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "principalMint" TEXT,
    "principalDec" INTEGER,
    "collateralKind" TEXT NOT NULL,
    "collateralMint" TEXT,
    "collateralDec" INTEGER,
    "principalAmt" DECIMAL(38,0) NOT NULL,
    "remainingAmt" DECIMAL(38,0) NOT NULL,
    "collateralAmt" DECIMAL(38,0) NOT NULL,
    "remainingColl" DECIMAL(38,0) NOT NULL,
    "apyBps" INTEGER NOT NULL,
    "durationS" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiredAt" TIMESTAMP(3) NOT NULL,
    "allowExtend" BOOLEAN NOT NULL,
    "allowPartial" BOOLEAN NOT NULL,
    "whitelisted" BOOLEAN NOT NULL,
    "funded" BOOLEAN,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ObOffer_pkey" PRIMARY KEY ("pubkey")
);

-- CreateTable
CREATE TABLE "SyncState" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncState_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "ApiCache" (
    "key" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "sha256" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ttlSec" INTEGER NOT NULL,

    CONSTRAINT "ApiCache_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "CollateralRating" (
    "id" TEXT NOT NULL,
    "mint" TEXT NOT NULL,
    "day" TIMESTAMP(3) NOT NULL,
    "model" TEXT NOT NULL,
    "pdByTerm" JSONB NOT NULL,
    "maxLtv" JSONB NOT NULL,
    "breakEvenApy" JSONB NOT NULL,
    "haircut" DOUBLE PRECISION NOT NULL,
    "inputsHash" TEXT NOT NULL,
    "attestation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollateralRating_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModelRun" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "configHash" TEXT NOT NULL,
    "planHash" TEXT,
    "resultsHash" TEXT,
    "report" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModelRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttestationRecord" (
    "id" TEXT NOT NULL,
    "cluster" TEXT NOT NULL,
    "schemaName" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttestationRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertSub" (
    "userId" TEXT NOT NULL,
    "wallet" TEXT NOT NULL,
    "telegram" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertSub_pkey" PRIMARY KEY ("userId","wallet")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_walletAddress_key" ON "User"("walletAddress");

-- CreateIndex
CREATE INDEX "ErrorLog_errorCode_idx" ON "ErrorLog"("errorCode");

-- CreateIndex
CREATE INDEX "ErrorLog_createdAt_idx" ON "ErrorLog"("createdAt");

-- CreateIndex
CREATE INDEX "ObLoan_collateralMint_idx" ON "ObLoan"("collateralMint");

-- CreateIndex
CREATE INDEX "ObLoan_lender_idx" ON "ObLoan"("lender");

-- CreateIndex
CREATE INDEX "ObLoan_borrower_idx" ON "ObLoan"("borrower");

-- CreateIndex
CREATE INDEX "ObLoan_outcome_idx" ON "ObLoan"("outcome");

-- CreateIndex
CREATE INDEX "ObLoan_createdAt_idx" ON "ObLoan"("createdAt");

-- CreateIndex
CREATE INDEX "ObOffer_collateralMint_idx" ON "ObOffer"("collateralMint");

-- CreateIndex
CREATE INDEX "ObOffer_closed_expiredAt_idx" ON "ObOffer"("closed", "expiredAt");

-- CreateIndex
CREATE INDEX "ApiCache_source_path_idx" ON "ApiCache"("source", "path");

-- CreateIndex
CREATE UNIQUE INDEX "CollateralRating_mint_day_model_key" ON "CollateralRating"("mint", "day", "model");

-- CreateIndex
CREATE UNIQUE INDEX "AttestationRecord_address_key" ON "AttestationRecord"("address");

-- AddForeignKey
ALTER TABLE "AlertSub" ADD CONSTRAINT "AlertSub_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
