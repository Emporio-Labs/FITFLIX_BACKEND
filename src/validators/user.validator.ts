import z from "zod";
import { ExpertType, Gender } from "../models/Enums";

const genderValues = Object.values(Gender) as [string, ...string[]];

const legacyNumericGender: Record<string, string> = {
	"0": Gender.Male,
	"1": Gender.Female,
	"2": Gender.Other,
};

export const normalizeGender = (value: unknown): unknown => {
	if (typeof value === "number" && Number.isInteger(value)) {
		return legacyNumericGender[String(value)] ?? value;
	}

	if (typeof value !== "string") {
		return value;
	}

	const normalized = value.trim();
	if (!normalized) {
		return undefined;
	}

	if (/^\d+$/.test(normalized) && legacyNumericGender[normalized]) {
		return legacyNumericGender[normalized];
	}

	const lower = normalized.toLowerCase();
	if (lower === "others") {
		return Gender.Other;
	}

	const enumMatch = genderValues.find(
		(genderValue) => genderValue.toLowerCase() === lower,
	);
	return enumMatch ?? normalized;
};

const requiredString = z.string().trim().min(1);

const optionalString = z.preprocess((value) => {
	if (typeof value === "string" && value.trim() === "") {
		return undefined;
	}

	return value;
}, z.string().trim().min(1).optional());

const optionalAgeNumber = z.preprocess((value) => {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value === "string" && value.trim() === "") {
		return undefined;
	}

	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}

	if (typeof value === "string") {
		return Number(value.trim());
	}

	return value;
}, z.number().int().min(0).max(130).optional());

const requiredGenderString = z.preprocess(
	normalizeGender,
	z.enum(genderValues),
);

const optionalGenderString = z.preprocess((value) => {
	if (value === undefined || value === null) {
		return undefined;
	}

	return normalizeGender(value);
}, z.enum(genderValues).optional());

const optionalDate = z.preprocess((value) => {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value === "string" && value.trim() === "") {
		return undefined;
	}

	if (value instanceof Date) {
		return value;
	}

	if (typeof value === "string" || typeof value === "number") {
		const parsedDate = new Date(value);
		if (!Number.isNaN(parsedDate.getTime())) {
			return parsedDate;
		}
	}

	return value;
}, z.date().optional());

const strongPassword = z
	.string()
	.min(8, "Password must be at least 8 characters")
	.regex(/[A-Za-z]/, "Password must include at least one letter")
	.regex(/\d/, "Password must include at least one number");

// Admin-only: which kind of expert this account is, or null for a member.
// This is what makes a nutritionist queryable — see resolveExpertsOfType.
// "facility" is deliberately absent: it tags fungible slot inventory, not a
// person, so it can never be someone's staff role.
const STAFF_ROLE_VALUES = [
	ExpertType.Nutritionist,
	ExpertType.Trainer,
	ExpertType.Doctor,
	ExpertType.SportsScientist,
] as [string, ...string[]];

const optionalStaffRole = z.preprocess(
	(v) => (v === "" || v === "none" ? null : v),
	z.enum(STAFF_ROLE_VALUES).nullable().optional(),
);

// The member's home club (a Location _id). Empty string / "none" clears it; a
// concrete value must look like an ObjectId (existence + active state are
// checked in the controller via resolveLocationId). Stored on
// `homeLocationId`; `homeClubId` is the staff console's name for the same field.
const optionalHomeLocationId = z.preprocess(
	(v) => (v === "" || v === "none" ? null : v),
	z
		.string()
		.trim()
		.regex(/^[a-fA-F0-9]{24}$/, "Invalid home club id")
		.nullable()
		.optional(),
);

export const createUserBodySchema = z.object({
	username: requiredString,
	phone: requiredString,
	email: z.string().email().toLowerCase().optional(),
	// Staff create this account; the desk often doesn't know the age.
	age: optionalAgeNumber,
	gender: requiredGenderString,
	password: strongPassword.optional(),
	dateOfBirth: optionalDate,
	emergencyContact: optionalString,
	address: optionalString,
	onboarded: z.boolean().optional().default(false),
	staffRole: optionalStaffRole,
	homeLocationId: optionalHomeLocationId,
	homeClubId: optionalHomeLocationId,
	memberType: z.enum(["offline", "online"]).optional(),
});

export const updateUserBodySchema = z
	.object({
		username: optionalString,
		phone: optionalString,
		email: z.preprocess((value) => {
			if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
				return undefined;
			}

			return value;
		}, z.string().email().optional().nullable()),
		age: optionalAgeNumber,
		gender: optionalGenderString,
		healthGoals: z.array(z.string()).optional(),
		dateOfBirth: optionalDate,
		emergencyContact: optionalString,
		address: optionalString,
		password: strongPassword.optional(),
		onboarded: z.boolean().optional(),
		staffRole: optionalStaffRole,
		homeLocationId: optionalHomeLocationId,
		homeClubId: optionalHomeLocationId,
		memberType: z.enum(["offline", "online"]).optional(),
	})
	.refine((payload) => Object.keys(payload).length > 0, {
		message: "At least one field is required",
	});

export const updateMyPasswordBodySchema = z
	.object({
		currentPassword: z.string().min(1, "Current password is required"),
		newPassword: strongPassword,
	})
	.refine((payload) => payload.currentPassword !== payload.newPassword, {
		message: "New password must be different from current password",
		path: ["newPassword"],
	});

export const assignTrainerBodySchema = z.object({
	trainerId: z.string().min(1).nullable(),
});

export const adminAmendPhoneBodySchema = z.object({
	phone: requiredString,
	reason: z
		.string()
		.trim()
		.min(5, "Reason must be at least 5 characters")
		.max(500, "Reason must be at most 500 characters"),
});

export type CreateUserBody = z.infer<typeof createUserBodySchema>;
export type UpdateUserBody = z.infer<typeof updateUserBodySchema>;
export type UpdateMyPasswordBody = z.infer<typeof updateMyPasswordBodySchema>;
export type AssignTrainerBody = z.infer<typeof assignTrainerBodySchema>;
export type AdminAmendPhoneBody = z.infer<typeof adminAmendPhoneBodySchema>;

export const listUsersQuerySchema = z.object({
	search: z.string().trim().optional(),
	status: z
		.enum(["all", "pending", "booked"])
		.optional()
		.default("all")
		.transform((v) => (v === "all" ? undefined : v)),
	page: z.coerce.number().int().min(1).default(1),
	limit: z.coerce.number().int().min(1).max(1000).default(1000),
	sort: z
		.enum(["username", "email", "phone", "createdAt"])
		.default("createdAt"),
	order: z.enum(["asc", "desc"]).default("desc"),
	// Only members whose home club is this branch. Absent lists every branch.
	locationId: z.string().trim().min(1).optional(),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
