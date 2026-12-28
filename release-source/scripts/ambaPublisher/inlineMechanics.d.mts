export type NativeMarker = { start: number; end: number; kind: string; body: string; label?: string; raw: string };
export function nativeMarkerAt(source: string, start?: number): NativeMarker | null;
export function checkIdentity(body: string): string;
export function mechanicIdentity(marker: NativeMarker | string): string | null;
export function adjacentMechanic(text: string, marker: string): boolean;
export function enrichFoundryMechanics(html: string): string;
export function splitFoundryTableCells(row: string): string[];
