// Run with node --import tsx and two private batch directories.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {studyModels} from '../../agent/evals/statistics/model-study.ts';
import assert from 'node:assert/strict';
const args=process.argv.slice(2);
assert.equal(args.length,2,"Supply reference and candidate batch directories");
const read=dir=>[1,2,3].map(i=>JSON.parse(readFileSync(join(dir,'run-'+i+'.json'),'utf8')));
console.log(JSON.stringify(studyModels(read(args[0]),read(args[1])),null,2));
