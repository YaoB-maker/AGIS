import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planRetries} from '../src/retry.mjs';
test('无法确认验收身份时保留成功执行，不重新执行任务',()=>{
 const task={id:'t1',title:'测试',goal:'保留成功执行及独立验收证据',cwd:process.cwd(),acceptance:['正确'],allowedPaths:['out.txt'],attempt:1};
 const result={status:'ok',summary:'实现已完成',evidence:{observedChanges:['out.txt']}};
 const verdict={verdict:'fail',category:'verification',retryable:false,incomplete:true,reason:'verifier identity unverified'};
 assert.deepEqual(planRetries([task],new Map([['t1',{result}]]),new Map([['t1',verdict]]),{}),[]);
});
