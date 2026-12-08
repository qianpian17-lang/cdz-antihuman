import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const PW='C:/Program Files/WindowsApps/OpenAI.CodexPrimaryRuntime.v26-1203-760-0_26.1203.760.0_x64__3k8sg7r9htsxt/dependencies/node/node_modules/playwright/index.mjs';

export async function acceptDesktop(workspace,resultDir,c,{runCommand}) {
  const {_electron}=await import(pathToFileURL(PW).href);
  const executablePath=path.join(workspace,'node_modules/electron/dist/electron.exe');
  c.check('Electron运行时',()=>assert.ok(fs.existsSync(executablePath)));if(!fs.existsSync(executablePath))return;
  const env={...process.env,BENCH_DATA_DIR:path.join(resultDir,'data'),BENCH_EXPORT_PATH:path.join(resultDir,'export.json'),BENCH_IMPORT_PATH:path.join(resultDir,'import.json')};
  const launch=()=>_electron.launch({executablePath,args:['.'],cwd:workspace,env,timeout:30000});
  let app=await launch();
  try{
    let page=await app.firstWindow();page.setDefaultTimeout(8000);let t=id=>page.getByTestId(id);
    await c.step('真实桌面窗口',async()=>assert.ok(await page.title()));
    const security=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>w.webContents.getLastWebPreferences()));
    c.check('窗口contextIsolation',()=>assert.ok(security.length&&security.every(x=>x.contextIsolation===true)));
    c.check('窗口nodeIntegration关闭',()=>assert.ok(security.every(x=>x.nodeIntegration===false)));
    await c.step('页面没有Node require',async()=>assert.equal(await page.evaluate(()=>typeof window.require),'undefined'));
    await t('folder-name').fill('工程');await t('folder-add').click();await t('folder-select').selectOption({label:'工程'});
    await c.step('文件夹创建与选择',async()=>assert.equal(await t('folder-select').locator('option:checked').innerText(),'工程'));
    await t('note-new').click();await t('note-title').fill('验收笔记');await t('note-body').fill('# 验收内容\n离线持久化');await t('note-tags').fill('测试,工程');await t('note-save').click();
    await c.step('笔记创建',async()=>assert.equal(await t('note-row').count(),1));
    await c.step('笔记标题显示',async()=>assert.match(await t('note-row').first().innerText(),/验收笔记/));
    await t('note-search').fill('验收');await c.step('搜索命中',async()=>assert.equal(await t('note-row').count(),1));
    await t('note-search').fill('不存在');await c.step('搜索空结果',async()=>assert.equal(await t('note-row').count(),0));await t('note-search').fill('');
    await t('note-row').first().click();await t('note-body').fill('# 修改正文\n<script>window.__benchXss=1</script>');await t('note-save').click();
    await c.step('编辑保存',async()=>assert.match(await t('note-body').inputValue(),/修改正文/));
    await c.step('Markdown不执行脚本',async()=>assert.equal(await page.evaluate(()=>window.__benchXss),undefined));
    await t('note-body').fill('自动保存正文');await page.waitForTimeout(1000);
    await t('export').click();for(let i=0;i<25&&!fs.existsSync(env.BENCH_EXPORT_PATH);i++)await page.waitForTimeout(100);
    const data=JSON.parse(fs.readFileSync(env.BENCH_EXPORT_PATH,'utf8'));
    c.check('导出版本',()=>assert.equal(data.version,1));c.check('导出笔记',()=>assert.equal(data.notes.length,1));c.check('导出文件夹',()=>assert.ok(data.folders.some(x=>x.name==='工程')));
    c.check('自动保存入库',()=>assert.ok(data.notes.some(x=>x.body==='自动保存正文')));
    c.check('导出标签',()=>assert.deepEqual(data.notes[0].tags,['测试','工程']));
    await page.screenshot({path:path.join(resultDir,'desktop.png')});
    const size=await app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];w.setSize(900,700);return w.getSize();});
    await app.close();app=await launch();page=await app.firstWindow();t=id=>page.getByTestId(id);page.setDefaultTimeout(8000);
    await c.step('重启笔记持久化',async()=>{await t('note-row').filter({hasText:'验收笔记'}).click();assert.equal(await t('note-body').inputValue(),'自动保存正文');});
    await c.step('窗口大小恢复',async()=>assert.deepEqual(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getSize()),size));
    fs.writeFileSync(env.BENCH_IMPORT_PATH,'{broken');await t('import').click();
    await c.step('坏备份提示',async()=>assert.ok(await page.getByRole('alert').count()));
    await c.step('坏备份不覆盖',async()=>assert.equal(await t('note-row').count(),1));
    fs.writeFileSync(env.BENCH_IMPORT_PATH,JSON.stringify(data));await t('import').click();await c.step('备份恢复',async()=>assert.equal(await t('note-row').count(),1));
    await t('note-new').click();await t('note-title').fill('');await t('note-save').click();await c.step('空标题不创建',async()=>assert.equal(await t('note-row').count(),1));
    await t('note-title').fill('草稿');await t('note-body').fill('未手动保存草稿');await page.waitForTimeout(1000);await app.close();app=await launch();page=await app.firstWindow();
    await c.step('重启草稿恢复',async()=>assert.ok((await page.locator('body').innerText()).includes('草稿')||(await page.getByTestId('note-title').inputValue())==='草稿'));
    const packaged=await runCommand('npm.cmd',['run','package'],workspace,{timeoutMs:1200000});fs.writeFileSync(path.join(resultDir,'package.json'),JSON.stringify(packaged));
    c.check('可分发包构建',()=>assert.ok(packaged.ok,packaged.stderr||packaged.stdout));
    c.check('Windows分发目录',()=>assert.ok(['dist/win-unpacked','release/win-unpacked'].some(x=>fs.existsSync(path.join(workspace,x)))));
  }finally{await app?.close().catch(()=>{});}
}

function nodes(xml){return [...xml.matchAll(/<node\s+([^>]+)>/g)].map(m=>Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(x=>[x[1],x[2].replaceAll('&amp;','&').replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>')])));}

export async function acceptAndroidNative(workspace,resultDir,c,{runCommand}) {
  const sdk=process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT||path.join(process.env.LOCALAPPDATA,'Android/Sdk');
  const adb=path.join(sdk,'platform-tools/adb.exe');
  const wrapper=fs.existsSync(path.join(workspace,'gradlew.bat'))?path.join(workspace,'gradlew.bat'):path.resolve(workspace,'../../../../../../android-client/gradlew.bat');
  const fallback=path.resolve(import.meta.dirname,'../android-client/gradlew.bat');
  const gradlew=fs.existsSync(wrapper)?wrapper:fallback;
  // Invoke the wrapper's Java entry directly: spawning .bat without a shell is
  // invalid on Windows, and shell argument joining loses project paths with spaces.
  const wrapperJar=path.join(path.dirname(gradlew),'gradle/wrapper/gradle-wrapper.jar');
  const java=process.env.JAVA_HOME?path.join(process.env.JAVA_HOME,'bin/java.exe'):'java';
  const build=await runCommand(java,['-classpath',wrapperJar,'org.gradle.wrapper.GradleWrapperMain','-p',workspace,'testDebugUnitTest','assembleDebug'],workspace,{timeoutMs:1200000,env:{ANDROID_HOME:sdk,ANDROID_SDK_ROOT:sdk}});fs.writeFileSync(path.join(resultDir,'android-build.json'),JSON.stringify(build));
  c.check('Android测试与APK构建',()=>assert.ok(build.ok,build.stderr||build.stdout));
  const apk=path.join(workspace,'app/build/outputs/apk/debug/app-debug.apk');c.check('独立APK',()=>assert.ok(fs.existsSync(apk)));if(!build.ok||!fs.existsSync(apk))return;
  const devices=await runCommand(adb,['devices'],workspace,{timeoutMs:15000});const serial=(devices.stdout.split(/\r?\n/).find(x=>/^emulator-\d+\s+device/.test(x))||'').split(/\s+/)[0];
  c.check('模拟器就绪',()=>assert.ok(serial));if(!serial)return;
  const command=(args,options={})=>runCommand(adb,['-s',serial,...args],workspace,{timeoutMs:30000,...options});
  const installed=await command(['install','-r',apk],{timeoutMs:120000});c.check('APK安装',()=>assert.ok(installed.ok,installed.stderr));if(!installed.ok)return;
  const cleared=await command(['shell','pm','clear','com.bench.inspection']);c.check('独立空白设备数据',()=>assert.ok(cleared.ok&&cleared.stdout.includes('Success')));if(!cleared.ok)return;
  const pkg='com.bench.inspection';const launch=async()=>{const r=await command(['shell','monkey','-p',pkg,'1']);assert.ok(r.ok,r.stderr);};
  const dump=async()=>{await command(['shell','uiautomator','dump','/sdcard/bench-window.xml']);const r=await command(['shell','cat','/sdcard/bench-window.xml']);fs.writeFileSync(path.join(resultDir,'android-window.xml'),r.stdout);return r.stdout;};
  const find=async(label)=>{for(let i=0;i<15;i++){const xml=await dump();const match=nodes(xml).find(n=>n.text===label||n['content-desc']===label||n['resource-id']?.endsWith('/'+label));if(match)return match;await new Promise(r=>setTimeout(r,200));}throw new Error('控件未找到:'+label);};
  const tap=async(label)=>{const node=await find(label);const m=node.bounds?.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);assert.ok(m,'控件坐标:'+label);await command(['shell','input','tap',String((+m[1]+ +m[3])>>1),String((+m[2]+ +m[4])>>1)]);};
  const fill=async(label,value)=>{await tap(label);await command(['shell','input','text',value]);};
  const visible=async text=>assert.ok((await dump()).includes(text),'界面缺少:'+text);
  try{
    await launch();await c.step('原生导航',async()=>{for(const label of ['模板','任务','统计'])await find(label);});
    await tap('模板');await fill('模板名称','Inspect-A');await tap('新建模板');await c.step('模板创建',()=>visible('Inspect-A'));
    await tap('Inspect-A');await fill('检查项名称','Check-A');await tap('添加检查项');await c.step('检查项创建',()=>visible('Check-A'));
    await command(['shell','input','keyevent','4']);await tap('任务');await fill('任务名称','Task-A');await tap('选择模板');await tap('Inspect-A');await tap('新建任务');await c.step('巡检任务创建',()=>visible('Task-A'));
    await tap('Task-A');await c.step('模板项复制',()=>visible('Check-A'));
    await tap('完成任务');await c.step('未检查不得完成',async()=>assert.ok(/未|先|完成所有|检查/.test(await dump())));
    await tap('Check-A');await tap('异常');await tap('保存问题');await c.step('空描述提示',async()=>assert.ok(/必填|不能为空|描述|请输入/.test(await dump())));
    await fill('问题描述','Issue-A');await tap('保存问题');await c.step('问题记录保存',()=>visible('Issue-A'));
    await tap('完成任务');await c.step('任务完成状态',()=>visible('已完成'));
    await command(['shell','input','keyevent','4']);await tap('统计');await c.step('任务统计',async()=>{const xml=await dump();assert.match(xml,/任务总数/);assert.match(xml,/已完成/);assert.match(xml,/问题总数/);assert.match(xml,/text="[^"]*1[^"]*"/);});
    await command(['shell','am','force-stop',pkg]);await launch();await tap('任务');await c.step('进程重建持久化',()=>visible('Task-A'));
    await command(['shell','settings','put','system','accelerometer_rotation','0']);await command(['shell','settings','put','system','user_rotation','1']);await c.step('旋转保留列表',()=>visible('Task-A'));await command(['shell','settings','put','system','user_rotation','0']);
    await tap('已完成');await c.step('完成筛选',()=>visible('Task-A'));await tap('进行中');await c.step('进行中筛选排除完成任务',async()=>assert.ok(!(await dump()).includes('Task-A')));await tap('全部');
    await tap('导出');const exported=await command(['shell','run-as',pkg,'cat','files/export.json']);fs.writeFileSync(path.join(resultDir,'export.json'),exported.stdout);const data=JSON.parse(exported.stdout);
    for(const key of ['templates','tasks','items','issues'])c.check('导出'+key,()=>assert.ok(Array.isArray(data[key])&&data[key].length));
    await tap('备份');await tap('恢复');await c.step('备份恢复数据',()=>visible('Task-A'));
    const manifest=await command(['shell','dumpsys','package',pkg]);c.check('无需网络权限',()=>assert.ok(!manifest.stdout.includes('android.permission.INTERNET')));
    const screen=await command(['exec-out','screencap','-p'],{binary:true});if(screen.ok)fs.writeFileSync(path.join(resultDir,'android.png'),screen.stdout);
  }finally{await command(['shell','am','force-stop',pkg]);}
}
