import { Router } from 'express';
import { readChanges } from '../local-first/changes.js';
import { respond } from '../middleware/respond.js';
import asyncHandler from '../utils/async-handler.js';

const router = Router();

router.get(
	'/:target/changes',
	asyncHandler(async (req, res, next) => {
		// A cursor read: a cached page would hide newer changes
		res.locals['cache'] = false;

		res.locals['payload'] = {
			data: await readChanges(req.params['target']!, req.query, {
				accountability: req.accountability ?? null,
				schema: req.schema,
			}),
		};

		return next();
	}),
	respond,
);

export default router;
