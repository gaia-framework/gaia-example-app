import express from "express";
import { AuthenticatedRequest, authMiddleware } from "@gaia-framework/backend-core";

const customRouter = express.Router();

customRouter.get('/foo', authMiddleware(), (_: AuthenticatedRequest, res) => {
  res.json({ message: "Foo endpoint" });
});

customRouter.get('/bar', (_, res) => {
  res.json({ message: "Bar endpoint" });
});

export default customRouter;