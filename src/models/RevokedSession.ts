import mongoose from "mongoose";

/**
 * Tracks the minimum valid `tokenVersion` for users whose existing sessions
 * were revoked (for example, after an admin-assisted mobile number amendment).
 * Entries auto-expire once all older 240-day JWTs would have expired naturally.
 */
const revokedSessionSchema = new mongoose.Schema(
	{
		userId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			required: true,
			unique: true,
		},
		minTokenVersion: { type: Number, required: true, min: 1 },
		expiresAt: { type: Date, required: true },
	},
	{ timestamps: true },
);

revokedSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type RevokedSessionDocument = mongoose.InferSchemaType<
	typeof revokedSessionSchema
>;

const RevokedSession =
	(mongoose.models
		.RevokedSession as mongoose.Model<RevokedSessionDocument>) ||
	mongoose.model<RevokedSessionDocument>(
		"RevokedSession",
		revokedSessionSchema,
	);

export default RevokedSession;
