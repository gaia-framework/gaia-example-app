import express from "express";
import { AuthenticatedRequest, authMiddleware } from "@gaia-framework/backend-core";

const customRouter2 = express.Router();

customRouter2.get('/foo2', authMiddleware(), (_: AuthenticatedRequest, res) => {
  res.json({ message: "Foo at base path" });
});
customRouter2.get('/bar2', (_, res) => {
  res.json({ message: "Bar at base path" });
});

export default customRouter2;