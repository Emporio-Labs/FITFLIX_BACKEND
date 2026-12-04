import type { RequestHandler } from "express";
import mongoose from "mongoose";
import Exercise from "../models/Exercise";
import {
	createExerciseBodySchema,
	listExercisesQuerySchema,
	updateExerciseBodySchema,
} from "../validators/exercise.validator";
// Signing lives in a shared util because several endpoints return exercise
// documents (this catalog, live workout sessions, plan/assignment day details)
// and they must share one presigned-URL cache.
import { withSignedImages } from "../utils/exercise-images";
import { escapeRegex } from "../utils/regex";
import {
	isStaffAuthored,
	visibleExerciseClauses,
} from "../utils/exercise-visibility";

const getIdParam = (idParam: string | string[] | undefined): string | null => {
	if (
		typeof idParam !== "string" ||
		!mongoose.Types.ObjectId.isValid(idParam)
	) {
		return null;
	}
	return idParam;
};

export const listExercises: RequestHandler = async (req, res, next) => {
	try {
		const requester = req.user || { id: new mongoose.Types.ObjectId().toHexString() };
		if (!requester) {
			console.log("[listExercises] 401 Unauthorized");
			res.status(401).json({ message: "Unauthorized" });
			return;
		}

		const parsed = listExercisesQuerySchema.safeParse(req.query);
		if (!parsed.success) {
			console.error("[listExercises] 400 Validation failed:", req.query, parsed.error.issues);
			res.status(400).json({
				error: "Validation failed",
				code: "VALIDATION_ERROR",
				details: parsed.error.issues,
			});
			return;
		}

		const {
			muscleGroup,
			difficulty,
			section,
			exerciseType,
			equipment,
			search,
			isSystem,
			page,
			limit,
		} = parsed.data;

		// Soft-deleted exercises stay readable by the name-resolution joins in
		// the plan/assignment/session controllers, but must never appear in a
		// picker — otherwise a trainer can assign an exercise that is on its way
		// out and re-orphan the reference later.
		const filter: Record<string, unknown> = { isDeleted: { $ne: true } };

		if (typeof isSystem === "boolean") {
			if (isSystem) {
				filter.isSystem = true;
			} else {
				filter.isSystem = false;
				filter.createdBy = new mongoose.Types.ObjectId(requester.id);
			}
		} else {
			// System + gym staff library + the requester's own.
			filter.$or = await visibleExerciseClauses(requester.id);
		}

		if (muscleGroup) filter.muscleGroups = muscleGroup;
		if (difficulty) filter.difficulty = difficulty;
		// Array-membership match: returns exercises usable in this section.
		if (section) filter.sectionTypes = section;
		// Rows from before `exerciseType` existed have no value and count as
		// strength, so "strength" matches everything that isn't cardio.
		if (exerciseType === "cardio") filter.exerciseType = "cardio";
		else if (exerciseType === "strength")
			filter.exerciseType = { $ne: "cardio" };
		if (equipment)
			filter.equipment = { $regex: escapeRegex(equipment), $options: "i" };
		if (search) filter.name = { $regex: escapeRegex(search), $options: "i" };

		const [rows, total] = await Promise.all([
			Exercise.find(filter)
				.sort({ isSystem: -1, name: 1 })
				.skip((page - 1) * limit)
				.limit(limit)
				.lean(),
			Exercise.countDocuments(filter),
		]);

		const exercises = await Promise.all(rows.map(withSignedImages));

		res.status(200).json({
			exercises,
			pagination: {
				page,
				limit,
				total,
				totalPages: Math.ceil(total / limit),
			},
		});
	} catch (error) {
		console.error("[listExercises] 500 Error:", error);
		next(error);
	}
};

export const getExerciseById: RequestHandler = async (req, res, next) => {
	try {
		const requester = req.user;
		if (!requester) {
			res.status(401).json({ message: "Unauthorized" });
			return;
		}

		const id = getIdParam(req.params.id);
		if (!id) {
			res.status(400).json({ message: "Invalid exercise ID" });
			return;
		}

		const exercise = await Exercise.findById(id).lean();
		if (!exercise || exercise.isDeleted) {
			res.status(404).json({ message: "Exercise not found" });
			return;
		}

		if (
			!exercise.isSystem &&
			exercise.createdBy?.toString() !== requester.id &&
			!(await isStaffAuthored(exercise.createdBy))
		) {
			res.status(404).json({ message: "Exercise not found" });
			return;
		}

		res.status(200).json(await withSignedImages(exercise));
	} catch (error) {
		next(error);
	}
};

export const createExercise: RequestHandler = async (req, res, next) => {
	try {
		const requester = req.user;
		if (!requester) {
			res.status(401).json({ message: "Unauthorized" });
			return;
		}

		const parsed = createExerciseBodySchema.safeParse(req.body);
		if (!parsed.success) {
			res.status(400).json({
				error: "Validation failed",
				code: "VALIDATION_ERROR",
				details: parsed.error.issues,
			});
			return;
		}

		const exercise = await Exercise.create({
			...parsed.data,
			muscleGroups: parsed.data
				.muscleGroups as import("../models/Enums").MuscleGroup[],
			difficulty: parsed.data
				.difficulty as import("../models/Enums").ExerciseDifficulty,
			sectionTypes: parsed.data.sectionTypes as any,
			exerciseType: parsed.data
				.exerciseType as import("../models/Enums").ExerciseType,
			isSystem: requester.role === "admin",
			createdBy: new mongoose.Types.ObjectId(requester.id),
		});

		res.status(201).json(exercise);
	} catch (error) {
		next(error);
	}
};

export const updateExercise: RequestHandler = async (req, res, next) => {
	try {
		const requester = req.user;
		if (!requester) {
			res.status(401).json({ message: "Unauthorized" });
			return;
		}

		const id = getIdParam(req.params.id);
		if (!id) {
			res.status(400).json({ message: "Invalid exercise ID" });
			return;
		}

		const parsed = updateExerciseBodySchema.safeParse(req.body);
		if (!parsed.success) {
			res.status(400).json({
				error: "Validation failed",
				code: "VALIDATION_ERROR",
				details: parsed.error.issues,
			});
			return;
		}

		const exercise = await Exercise.findById(id);
		if (!exercise || exercise.isDeleted) {
			res.status(404).json({ message: "Exercise not found" });
			return;
		}

		if (exercise.isSystem) {
			res.status(403).json({ message: "Cannot modify a system exercise" });
			return;
		}

		if (exercise.createdBy?.toString() !== requester.id) {
			res
				.status(403)
				.json({ message: "Not authorized to modify this exercise" });
			return;
		}

		const updated = await Exercise.findByIdAndUpdate(id, parsed.data, {
			new: true,
		});

		res.status(200).json(updated);
	} catch (error) {
		next(error);
	}
};

export const deleteExercise: RequestHandler = async (req, res, next) => {
	try {
		const requester = req.user;
		if (!requester) {
			res.status(401).json({ message: "Unauthorized" });
			return;
		}

		const id = getIdParam(req.params.id);
		if (!id) {
			res.status(400).json({ message: "Invalid exercise ID" });
			return;
		}

		const exercise = await Exercise.findById(id);
		if (!exercise || exercise.isDeleted) {
			res.status(404).json({ message: "Exercise not found" });
			return;
		}

		if (exercise.isSystem) {
			res.status(403).json({ message: "Cannot delete a system exercise" });
			return;
		}

		if (exercise.createdBy?.toString() !== requester.id) {
			res.status(403).json({
				message: "Not authorized to delete this exercise",
			});
			return;
		}

		// Soft delete — see the note on `isDeleted` in models/Exercise.ts. A hard
		// delete here is what orphaned the plan and assignment rows that render
		// as "Deleted exercise"; the document has to stay so those joins resolve.
		exercise.isDeleted = true;
		await exercise.save();

		res.status(200).json({ message: "Exercise deleted" });
	} catch (error) {
		next(error);
	}
};
