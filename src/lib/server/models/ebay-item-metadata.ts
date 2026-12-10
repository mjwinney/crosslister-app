// src/lib/server/models/ebay-token.ts
import mongoose from 'mongoose';

const EbayItemMetadataSchema = new mongoose.Schema({
    itemId: { type: String, required: true },
    userId: { type: String, required: true },
    listing: {
        title: String,
        pictureURL: String,
        thumbnailURL: String,
        listedTime: Date,
        currentPrice: String,
        condition: String,
        category: String,
        description: String
    },
    sold: {
        soldPrice: Number,
        soldTime: Date,
        feePrice: Number,
        shippingLabelCost: Number,
        addFeeGeneral: Number,
        finalShippingCost: Number,
        transactionLedger: {
            calculationVersion: Number,
            transactions: [
                {
                    orderId: String,
                    transactionId: String,
                    transactionType: String,
                    transactionDate: Date,
                    description: String,
                    amount: Number,
                    bookingEntry: String,
                    feeType: String,
                    currency: String,
                    totalFeeAmount: Number
                }
            ],
            totalSaleAmount: Number,
            totalRefunds: Number,
            totalFees: Number,
            totalShippingLabels: Number,
            totalBuyerShipping: Number,
            totalOtherAmount: Number,
            netAmount: Number
        }
    },
    // Legacy fields are read until each user's records have been migrated.
    title: { type: String, required: false },
    purchasePrice: { type: Number, required: false },
    soldPrice: { type: Number, required: false },
    purchaseDate: { type: String, required: false }, // stored as MM/DD/YYYY string
    purchaseLocation: { type: String, required: false },
    storageLocation: { type: String, required: false },
    pictureURL: { type: String, required: false },
    listedTime: { type: Date, required: false }, // stored as iso string
    soldTime: { type: Date, required: false }, // stored as iso string
    feePrice: { type: Number, required: false },
    shippingLabelCost: { type: Number, required: false },
    addFeeGeneral: { type: Number, required: false },
    finalShippingCost: { type: Number, required: false },
    originalListedAt: { type: Date, required: false },
    currentListedAt: { type: Date, required: false },
    relist: {
        enabled: { type: Boolean, default: false },
        at: { type: Date, required: false, default: null },
        lastAttemptAt: { type: Date, required: false },
        lastResult: { type: String, required: false },
        attemptCount: { type: Number, required: false, default: 0 },
        discount: {
            enabled: { type: Boolean, default: false },
            percent: { type: Number, required: false, default: 5 },
            maxPercent: { type: Number, required: false, default: 20 },
            basePrice: { type: Number, required: false, default: null },
            lastPrice: { type: Number, required: false, default: null }
        }
    },
    // Add other relevant fields like creation date, user ID, etc.
    createdAt: { type: Date, default: Date.now },
});

// enforce uniqueness per user+item
EbayItemMetadataSchema.index({ itemId: 1, userId: 1 }, { unique: true });
EbayItemMetadataSchema.index({ 'relist.enabled': 1, 'relist.at': 1, userId: 1 });

export const EbayItemMetadata = mongoose.model('EbayItemMetadata', EbayItemMetadataSchema);
