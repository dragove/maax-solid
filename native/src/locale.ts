import { signal } from "nsh";
import type { Locale } from "../../src/shared/types";

export const locale = signal<Locale>("zh-CN");
export const tr = (zh: string, en: string) => (locale() === "zh-CN" ? zh : en);
