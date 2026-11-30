import "@testing-library/jest-dom";
import "fake-indexeddb/auto";
import { configure } from "@testing-library/react";
import { beforeEach } from "vitest";
import { resetDBInstance } from "../src/services/db";

configure({ asyncUtilTimeout: 4000 });

beforeEach(() => {
  resetDBInstance();
});
