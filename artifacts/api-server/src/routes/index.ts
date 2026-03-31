import { Router, type IRouter } from "express";
import healthRouter from "./health";
import toneRouter from "./tone";

const router: IRouter = Router();

router.use(healthRouter);
router.use(toneRouter);

export default router;
