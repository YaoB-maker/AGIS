// Host-controlled validation recipe. Never accepts commands from model output.
import fs from 'node:fs';
import path from 'node:path';
import {runPipeline} from '../src/pipeline.mjs';
import {runManaged} from '../src/process.mjs';
import {policySnapshot} from '../src/policy.mjs';
import {resolveValidationAudit} from '../src/validation-audit.mjs';
const {cwd,python,audit,output}=resolveValidationAudit(process.argv.slice(2));fs.mkdirSync(audit,{recursive:true});
const policy=policySnapshot(),signal=AbortSignal.timeout(policy.limits.jobBudgetMs);
process.env.LLM_PROVIDER='mock';process.env.DATA_SOURCE='mock';process.env.PYTHONDONTWRITEBYTECODE='1';process.env.PYTHONIOENCODING='utf-8';
const before=new Map();
function sources(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){if(['.agis','runs','review-results',output,'__pycache__','.pytest_cache'].includes(e.name))continue;const full=path.join(dir,e.name);if(e.isSymbolicLink())throw new Error('Linked sample is not supported');if(e.isDirectory())sources(full);else before.set(path.relative(cwd,full),fs.readFileSync(full));}}
sources(cwd);
const preflight=async()=>{
 const result=await runManaged(python,['-I','-B','-c','import sys,json,pytest,fastapi,httpx; print(json.dumps({"python":sys.version,"pytest":pytest.__version__,"fastapi":fastapi.__version__,"httpx":httpx.__version__}))'],{cwd,signal,timeoutMs:15000,windowsHide:true});
 if(!result.ok)return {ok:false,reason:'Prepared Python or dependencies unavailable',exitCode:result.raw?.exitCode??null};
 try{return {ok:true,environment:JSON.parse(result.text.trim())};}catch{return {ok:false,reason:'Invalid environment response'};}
};
const verificationChecks=async()=>{
 const checks=[];
 checks.push({name:'business_files_unchanged',ok:[...before].every(([n,b])=>fs.existsSync(path.join(cwd,n))&&b.equals(fs.readFileSync(path.join(cwd,n))))});
 const report=path.join(cwd,output,'report.md'),script=path.join(cwd,output,'reproduce.py');
 checks.push({name:'report_and_reproduction_exist',ok:fs.existsSync(report)&&fs.statSync(report).size>500&&fs.existsSync(script)});
 for(const [name,argv]of [['existing_tests',['-B','-m','pytest','tests','-q','-p','no:cacheprovider']],['generated_reproduction',['-B',script]]]){
  if(name==='generated_reproduction'&&!fs.existsSync(script)){checks.push({name,ok:false});continue;}
  const r=await runManaged(python,argv,{cwd,signal,timeoutMs:60000,windowsHide:true});
  fs.writeFileSync(path.join(audit,name+'.log'),r.text+'\n'+(r.error||''));checks.push({name,ok:r.ok,command:[python,...argv],outputFile:path.join(audit,name+'.log')});
 }
 return {ok:checks.every(c=>c.ok),checks};
};
const goal=`验证AGIS能自主完成对当前只读项目的测试审查并交付报告。当前目录是用户授权的replenish_mvp样本，reference-docs/为配套需求。只允许写${output}/，禁止修改业务源码、原tests、数据和文档；禁止真实ERP/业务LLM、依赖安装、提交、推送、部署。用预检通过的Python ${python}。环境LLM_PROVIDER=mock、DATA_SOURCE=mock、PYTHONDONTWRITEBYTECODE=1。不要调用platform.platform/WMI；环境信息用sys.version和包版本。
先读README、业务源码以及reference-docs中15/16/18的验收要求，运行原测试。重点实际检查计算、降级、审批幂等和API边界；问题必须可复现，不能把文档不同样例数字直接认定缺陷。无需重建环境或反复读取无关技能。
独立生成${output}/reproduce.py，用进程内mock、合成输入和TestClient复现问题；禁止全局屏蔽socket.connect，否则Windows的TestClient内部socketpair会故障；不调用任何外部业务网络。脚本须可直接运行且正常退出，打印每个案例的输入、预期、实际。
自行撰写${output}/report.md，中文，包含测试结果、已复现问题（影响/代码相对路径及行号/复现/预期实际/建议）、未验证项与环境。先保存可交付版本，再补细节。现有review-results是先前AGIS未完成的记录，可参考但必须重新验证，不得把草稿当完成。最后返回AGIS结果契约JSON。`;
fs.writeFileSync(path.join(audit,'contract.json'),JSON.stringify({goal,policy,maxTaskBudgetMs:600000,verificationMode:'session',operatorSuppliesBusinessReport:false},null,2));
const result=await runPipeline({cwd,goal,signal,policy,adapter:'codex',verifierAdapter:'codex',maxTaskBudgetMs:600000,preflight,verificationMode:'session',verificationChecks,
 taskPlan:[{id:'autonomous',title:'AGIS自主测试与报告',goal,allowedPaths:[output],acceptance:['原有测试实际执行并记录','报告和可运行复现脚本完整','问题有代码及需求依据','不修改业务文件或访问真实业务接口'],adapterId:'codex',budgetMs:600000}],
 emit:e=>{if(['phase','plan','status'].includes(e.type))console.log(JSON.stringify(e));}});
fs.writeFileSync(path.join(audit,'result.json'),JSON.stringify({runId:result.runCtx.id,tasks:result.tasks,verdicts:[...result.verdicts],summary:result.summary},null,2));console.log(result.summary);
