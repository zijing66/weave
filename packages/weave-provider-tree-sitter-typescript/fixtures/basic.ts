import { helper } from './util';
export class Box { area(): number { return helper(1); } }
export function run(): number { return new Box().area(); }
