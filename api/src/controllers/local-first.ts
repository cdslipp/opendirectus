import { Router } from 'express';
import { readChanges } from '../local-first/changes.js';
import { readRows } from '../local-first/rows.js';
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

router.get(
	'/:target/rows/:collection',
	asyncHandler(async (req, res, next) => {
		// Part of an initial sync, which has to see the rows as they are now
		res.locals['cache'] = false;

		res.locals['payload'] = {
			data: await readRows(req.params['target']!, req.params['collection']!, req.query, {
				accountability: req.accountability ?? null,
				schema: req.schema,
			}),
		};

		return next();
	}),
	respond,
);

export default router;
