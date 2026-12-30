/** Checks the actual frontend API client against Express mount/route declarations.
 * Generates a deterministic OpenAPI operation inventory and a consumer map.
 * Uses the frontend's installed TypeScript parser; does not execute app code.
 */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
const frontend=resolve(process.argv[2]||'../frontend');
const backend=resolve(import.meta.dirname,'..');
const require=createRequire(resolve(frontend,'package.json'));
const ts=require('typescript');
const parse=async path=>ts.createSourceFile(path,await readFile(path,'utf8'),ts.ScriptTarget.Latest,true,path.endsWith('.ts')?ts.ScriptKind.TS:ts.ScriptKind.JS);
const visit=(root,fn)=>{fn(root);ts.forEachChild(root,c=>visit(c,fn));};
const literal=n=>n&&ts.isStringLiteralLike(n)?n.text:null;
const property=(n,obj)=>ts.isPropertyAccessExpression(n.expression)&&ts.isIdentifier(n.expression.expression)&&n.expression.expression.text===obj?n.expression.name.text:null;
const methods=new Set(['get','post','put','patch','delete','head','options']);
const location=(n,source)=>source.getLineAndCharacterOfPosition(n.getStart(source)).line+1;
const entry=await parse(resolve(backend,'index.js'));
const imports=new Map(), mounts=[];
visit(entry,n=>{
  if(ts.isImportDeclaration(n)&&n.importClause?.name&&literal(n.moduleSpecifier)?.startsWith('./routes/'))
    imports.set(n.importClause.name.text,n.moduleSpecifier.text);
  if(ts.isCallExpression(n)&&property(n,'app')==='use'&&literal(n.arguments[0])?.startsWith('/api/')&&ts.isIdentifier(n.arguments[1]))
    mounts.push([literal(n.arguments[0]),n.arguments[1].text]);
});
const operations=[];
const add=(method,path,file,line)=>{
  assert(path.startsWith('/api/'),`Unexpected API path: ${path}`);
  operations.push({method:method.toUpperCase(),path:path.replace(/\/:([A-Za-z_][\w]*)/g,'/{$1}').replace(/\/$/,''),file,line});
};
visit(entry,n=>{
  if(ts.isCallExpression(n)&&methods.has(property(n,'app'))&&literal(n.arguments[0])?.startsWith('/api/'))
    add(property(n,'app'),literal(n.arguments[0]),'index.js',location(n,entry));
});
for(const [prefix,ident] of mounts){
  const file=imports.get(ident);
  assert(file,`Cannot resolve mounted router ${ident}`);
  const source=await parse(resolve(backend,file));
  visit(source,n=>{
    if(!ts.isCallExpression(n)||!methods.has(property(n,'router')))return;
    const route=literal(n.arguments[0]);
    assert(route!==null,`Nonliteral router declaration ${file}:${location(n,source)}; extend the parser explicitly`);
    add(property(n,'router'),prefix+(route==='/'?'':route),file.slice(2),location(n,source));
  });
}
operations.sort((a,b)=>a.path.localeCompare(b.path)||a.method.localeCompare(b.method));
const shape=p=>p.replace(/\{[^}]+\}/g,'{}').replace(/\/$/,'');
const key=(m,p)=>m+' '+shape(p);
const byKey=new Map();
for(const op of operations){const k=key(op.method,op.path);assert(!byKey.has(k),`Duplicate route ${k}`);byKey.set(k,op);}
const client=await parse(resolve(frontend,'src/app/services/api.ts'));
const functionScope=n=>{let p=n.parent;while(p&&!ts.isFunctionLike(p))p=p.parent;return p;};
function textOf(n,scope,seen=new Set()){
  if(!n)return '';
  if(ts.isStringLiteralLike(n))return n.text;
  if(ts.isParenthesizedExpression(n))return textOf(n.expression,scope,seen);
  if(ts.isTemplateExpression(n))return n.head.text+n.templateSpans.map(s=>textOf(s.expression,scope,seen)+s.literal.text).join('');
  if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken)return textOf(n.left,scope,seen)+textOf(n.right,scope,seen);
  if(ts.isConditionalExpression(n)){
    const options=[textOf(n.whenTrue,scope,seen),textOf(n.whenFalse,scope,seen)];
    // Query-string suffixes do not change the path.
    if(options.every(s=>!s||s.startsWith('?')))return options.find(s=>s.startsWith('?'))||'';
    assert.equal(options[0],options[1],'Conditional path has multiple possible routes; extend the parser');
    return options[0];
  }
  if(ts.isIdentifier(n)){
    if(n.text==='API_BASE_URL')return '';
    if(!seen.has(n.text)&&scope){
      const defs=[];visit(scope,x=>{if(ts.isVariableDeclaration(x)&&ts.isIdentifier(x.name)&&x.name.text===n.text&&x.initializer)defs.push(x.initializer);});
      if(defs.length===1)return textOf(defs[0],scope,new Set([...seen,n.text]));
    }
    return '{'+n.text+'}';
  }
  if(ts.isCallExpression(n)&&ts.isIdentifier(n.expression)&&n.expression.text==='encodeURIComponent')return textOf(n.arguments[0],scope,seen);
  return '{value}';
}
const calls=[];
visit(client,n=>{
  if(!ts.isCallExpression(n)||!ts.isIdentifier(n.expression))return;
  const kind=n.expression.text;
  if(kind!=='apiCall'&&kind!=='fetch')return;
  const scope=functionScope(n);
  const raw=textOf(n.arguments[0],scope);
  // The shared fetch(url,init) is a transport helper, not a second operation.
  if(kind==='fetch'&&!raw.startsWith('/api/'))return;
  assert(raw.startsWith('/api/'),`Cannot resolve API call at line ${location(n,client)}: ${raw}`);
  const path=raw.split('?')[0];
  const opts=n.arguments[1];
  assert(!opts||ts.isObjectLiteralExpression(opts),`Dynamic API options at line ${location(n,client)}`);
  const methodNode=opts?.properties.find(p=>ts.isPropertyAssignment(p)&&(p.name.getText(client)==='method'||literal(p.name)==='method'));
  const method=(methodNode?literal(methodNode.initializer):'GET')?.toUpperCase();
  assert(method,`Cannot resolve method at line ${location(n,client)}`);
  const matched=byKey.get(key(method,path));
  assert(matched,`Missing backend operation for ${method} ${path} (frontend api.ts:${location(n,client)})`);
  calls.push({method,path:matched.path,frontendLine:location(n,client),backend:matched.file});
});
assert(calls.length>=50,'Unexpectedly few client calls; inspect parser coverage');
assert(operations.length>=50,'Unexpectedly few backend routes');
const docs=resolve(backend,'docs');
const paths={};
for(const op of operations){
  const names=[...op.path.matchAll(/\{([^}]+)\}/g)].map(m=>m[1]);
  const item={tags:[op.path.split('/')[2]],operationId:op.method.toLowerCase()+'_'+op.path.slice(5).replace(/[^a-zA-Z0-9]+/g,'_').replace(/_$/,''),
    summary:op.method+' '+op.path,description:'Source: '+op.file+'. Request and response schemas are not fully specified in this generated inventory.',
    ...(names.length?{parameters:names.map(name=>({name,in:'path',required:true,schema:{type:'string'}}))}:{}),
    responses:{'2XX':{description:'Successful response; see route implementation and integration tests.'},default:{description:'Error response; see route implementation.'}},
    'x-source-file':op.file};
  (paths[op.path]??={})[op.method.toLowerCase()]=item;
}
const spec={openapi:'3.1.0',info:{title:'Finly API',version:'1.0.0',description:'Generated route inventory. Auth, request and response contracts must be read from the linked source and tests; this is not a fully typed SDK specification.'},servers:[{url:'https://api.nidhiflow.in'}],paths};
const output=JSON.stringify(spec,null,2)+'\n';
if(process.argv.includes('--write')){await mkdir(docs,{recursive:true});await writeFile(resolve(docs,'openapi.json'),output);}
else assert.equal(await readFile(resolve(docs,'openapi.json'),'utf8'),output,'OpenAPI drift: regenerate with --write and commit docs/openapi.json');
console.log(`API contract passed: ${calls.length} frontend call sites, ${operations.length} backend operations, ${new Set(calls.map(c=>key(c.method,c.path))).size} distinct client operations.`);
const internal=operations.filter(o=>!calls.some(c=>key(c.method,c.path)===key(o.method,o.path)));
console.log('Operations not called in api.ts (server-only/other clients): '+internal.map(o=>o.method+' '+o.path).join(', '));
