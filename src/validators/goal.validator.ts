import { z } from "zod";
import { GoalStatus, GoalType } from "../models/Enums";

export const createGoalSchema = z.object({
	type: z.nativeEnum(GoalType),
	title: z.string().trim().min(1, "title is required"),
	description: z.string().trim().optional(),
	startValue: z.number(),
	currentValue: z.number(),
	targetValue: z.number(),
	unit: z.string().trim().min(1, "unit is required"),
	// The member app sends Dart's DateTime.toIso8601String(), which has no "Z"
	// or offset for local dates (e.g. "2027-01-29T08:08:00.000"). Plain
	// .datetime() rejects that, which made every target-weight save fail.
	targetDate: z.string().datetime({ offset: true, local: true }).optional(),
});

export const updateGoalSchema = createGoalSchema.partial().extend({
	status: z.nativeEnum(GoalStatus).optional(),
});

export type CreateGoalInput = z.infer<typeof createGoalSchema>;
export type UpdateGoalInput = z.infer<typeof updateGoalSchema>;
