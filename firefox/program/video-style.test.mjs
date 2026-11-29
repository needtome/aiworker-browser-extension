import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {resolveVideoStyle, effectiveVideoStyle, mergeStyle, pickMusic, accentText, mergeAccentRules, finalizeSpeechText, cornerPosition, transitionTimeline, subtitleHtml, subtitleZone, fitSubtitleText, longestSubtitleText, logoOverlayPosition, logoPlateFilter, computeSubtitleAutoSize, splitSubtitleChunks, subtitleLayoutAtSize, detectVideoNumbers, scheduleVisualBeats, AI_WORKER_TEXT_SUBTITLE_MIN_PX, scaleSubtitleFontSizePx} from './video-style.mjs';
import {animationHtml, normalizeComposeScene, findSceneAsset} from './video.mjs';
import {buildOverlayHtml, seekAllToTime} from './video-pdx-title.mjs';
import {buildStaticStyleAss, readVisualAssetData} from './video-render-node.mjs';
const style={id:4,is_default:true,settings:{music_volume:.03,music_mode:'random',format_settings:{'9:16':{logo_size_percent:16,logo_corner:'top_left'}}},assets:[{id:1,kind:'music',start:9},{id:2,kind:'music',start:28.2},{id:3,kind:'logo'}]};
test('professional captions and titles default to large Noto Sans for Russian, English and Ukrainian',()=>{
 const labels=['Текст на сцені','A readable video title','Читабельний текст сцени'];
 for(const text of labels){const current=effectiveVideoStyle(null,'9:16');assert.equal(current.subtitle.font,'Noto Sans');assert.equal(current.subtitle.pixel_size,96);assert.equal(current.title.font_family,'Noto Sans');assert.equal(current.title.size,60);const html=subtitleHtml({text,duration:4},current,1080,1920,'9:16');assert.match(html,/font-family:'Noto Sans'/);assert.ok(html.includes(text));}
});
test('default and explicit styles deep merge only the overridden fields including zero',()=>{
 const out=resolveVideoStyle({style_overrides_json:'{"music_volume":0,"format_settings":{"9:16":{"logo_size_percent":10}}}'},{4:style});
 assert.equal(out.settings.music_volume,0);assert.equal(out.settings.format_settings['9:16'].logo_corner,'top_left');assert.equal(style.settings.music_volume,.03);
 assert.throws(()=>resolveVideoStyle({style_id:5},{4:style}));assert.equal(resolveVideoStyle({},{}),null);
 assert.equal({}.polluted,undefined);mergeStyle({},JSON.parse('{"__proto__":{"polluted":1}}'));assert.equal({}.polluted,undefined);
});
test('music chooses eligible library tracks and retains their start offsets; manual and none work',()=>{
 assert.equal(pickMusic(style,()=>0).start,9);assert.equal(pickMusic(style,()=>.999).start,28.2);
 assert.equal(pickMusic({...style,settings:{music_mode:'none'}}),null);
 assert.equal(pickMusic({...style,settings:{music_mode:'selected',music_asset_id:2}}).id,2);
});
test('kinetic overlay has no full-frame fill and uses a separate title',()=>{
 const html=animationHtml('kinetic_title',{text:'A title',overlay:true});assert.match(html,/padding:9%;background:transparent/);assert.ok(!html.includes('Subtitle words'));
 assert.match(animationHtml('kinetic_title',{text:'Intro'}),/background:#10131ce8/);
 const scene=normalizeComposeScene({text:'Subtitle words',title_text:'A title',title_animation:'hearts',asset:{path:'/etc/passwd'}});
 assert.equal(scene.title_text,'A title');assert.equal(scene.asset,undefined);
});
test('plugin particles and all text effects produce transparent escaped title HTML',()=>{
 for(const animation of ['hearts','sparkles','glitter','petals','stars','bubbles','snow','glow','bounce'])for(const textEffect of ['glow','bounce','wave','rainbow','shake','typewriter','hearts']){
  const html=buildOverlayHtml({text:'Safe <title>',width:1080,height:1920,fontSize:90,fontFamily:'Arial',curve:28,offsetTop:4.5,textColor:'#fff',strokeColor:'#000',strokeWidth:3,animation,textEffect});
  assert.match(html,/background:transparent/);assert.ok(!html.includes('Safe <title>'));assert.match(html,/data-anim/);
 }
});
test('transitions overlap the timeline and cut boundaries do not',()=>{
 const rows=transitionTimeline([{duration:3},{duration:4,transition_mode:'cut'},{duration:2}],{transition:'fade',transitionDuration:.5});
 assert.deepEqual(rows.map(x=>[x.start,x.end]),[[0,3],[2.5,6.5],[6.5,8.5]]);
 const cuts=transitionTimeline([{duration:3},{duration:4}],{transition:'cut',transitionDuration:2});
 assert.deepEqual(cuts.map(x=>[x.start,x.end,x.overlap]),[[0,3,0],[3,7,0]]);
 assert.deepEqual(cornerPosition('bottom_right',4,1080),['W-w-43','H-h-43']);
});
test('logo edge setting defaults off and mirrors flush positioning and rounded inner corners',()=>{
 assert.equal(logoPlateFilter('top_left'),null);
 assert.deepEqual(logoOverlayPosition('top_left',5,1080,false),['54','54']);
 assert.deepEqual(logoOverlayPosition('top_left',5,1080,true),['0','54']);
 assert.deepEqual(logoOverlayPosition('bottom_right',5,1080,true),['W-w','H-h-54']);
 const left=logoPlateFilter('top_left',true),right=logoPlateFilter('top_right',true);
 assert.match(left,/between\(X,W-/);assert.match(left,/between\(Y,0,/);assert.match(left,/between\(Y,H-/);assert.match(left,/H\*0\.1/);
 assert.match(right,/between\(X,0,/);assert.match(right,/between\(Y,0,/);assert.match(right,/between\(Y,H-/);
});
test('stress dictionary preserves word case and ignores ambiguous entries',()=>assert.equal(accentText('Белки и БЕЛОК, белка.', 'белкИ\nбелОк\nбелкА\nАбВ'),'Белк+и и БЕЛ+ОК, белк+а.'));
test('task accent rules replace account-style rules for the same word',()=>{
 const merged=mergeAccentRules('белОк\nмолокО\nсложнАя','бЕлок\nсложнАя');
 assert.equal(merged,'молокО\nбЕлок\nсложнАя');
 assert.equal(finalizeSpeechText('белок и молоко',merged), 'б+елок и молок+о');
});
test('subtitle letters reveal in a stationary box with manual punctuation-insensitive highlights',()=>{
 const html=subtitleHtml({text:'Первое слово!',duration:3,highlighted_tokens:['слово']},{text_animation:'letters',subtitle:{size:24,mode:'subtitle',highlight_color:'#ffc400'}},1080,1920,'9:16');
 assert.match(html,/animation:reveal/);assert.match(html,/color:#ffc400/);assert.ok(!html.includes('<script>'));
});
test('AI Worker text captions scale by 50 percent, split long copy, and keep overlays inside the final frame',()=>{
 const longText='AI Worker keeps every complete sentence readable in the final frame at 40 pixels. '.repeat(6).trim();
 assert.equal(AI_WORKER_TEXT_SUBTITLE_MIN_PX,84);
 assert.equal(scaleSubtitleFontSizePx(56,1.5),84);
 assert.equal(scaleSubtitleFontSizePx(100,1.5),150);
 const chunks=splitSubtitleChunks(longText,{size:144,width:812,maxLines:3,safety:.9});
 assert.ok(chunks.length>1);assert.equal(chunks.join(' '),longText);
 const html=subtitleHtml({text:longText,duration:12},{subtitle:{mode:'subtitle'},visual_pacing:{preset:'standard',interval:2}},1080,1920,'9:16',longText,{fontScale:1.5});
 const fontSize=Number(html.match(/data-fit-fixed-size="(\d+)"/)[1]);
 const top=Number(html.match(/class="pdx-subtitle" style="[^"]*top:(\d+(?:\.\d+)?)px/)[1]);
 const maxHeight=Number(html.match(/data-fit-height="(\d+)"/)[1]);
 assert.ok(fontSize>=AI_WORKER_TEXT_SUBTITLE_MIN_PX);assert.equal(Number(html.match(/font-size:(\d+)px/)[1]),fontSize);
 assert.ok((html.match(/class="pdx-caption-chunk"/g)||[]).length>1,'long captions are divided into timed, readable chunks');
 assert.ok(top+maxHeight<=1920*.96+1,'the expanded subtitle plate remains inside the final frame safe area');
 assert.match(html,/pdx-visual-beat\[data-kind="number"\]/,'visual callout overlays keep their own layer');
});
test('fixed AI Worker subtitle measurement keeps its requested size and wraps text instead of shrinking',async()=>{
 const text='A single exceptionallylongcaptionword wraps inside the subtitle plate.',box={style:{top:'400px'}};
 let content='';let probe;
 const el={dataset:{fitMax:'120',fitMin:'120',fitFixedSize:'120',fitHeight:'900',fitPad:'30',fitFont:'Roboto Condensed',fitWords:'12',fitText:text},style:{cssText:'line-height:1.09;font-size:120px'},clientWidth:812,parentElement:box,innerText:text,textContent:text};
 const previous=globalThis.document;
 globalThis.document={querySelector:()=>el,createElement:tag=>{
  if(tag==='div'){
   probe={style:{},clientWidth:812,appendChild(){}};
   Object.defineProperty(probe,'textContent',{get:()=>content,set:value=>{content=String(value);}});
   Object.defineProperty(probe,'scrollHeight',{get:()=>Math.ceil(Math.max(1,[...content].length*120*.5/probe.clientWidth)*120*1.09)});
   return probe;
  }
  return {textContent:tag==='br'?'\n':'',style:{},get offsetWidth(){return 0;}};
 },createTextNode:value=>({textContent:value}),body:{appendChild(){},removeChild(){}},fonts:{load:async()=>[]}};
 let result;
 try{result=await fitSubtitleText();}finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
 assert.equal(result.size,120);assert.equal(el.style.fontSize,'120px');assert.equal(result.overflow,false);
 assert.equal(box.style.top,'400px','the plate top stays fixed');assert.ok(Number.parseFloat(box.style.height)<=900);
});
test('visual pacing chunks stay within two measured lines and never split a word',()=>{
 const text='Первое длинное предложение с важным числом 25 процентов, а затем короткое продолжение. Ещё одна фраза о здоровье.';
 const chunks=splitSubtitleChunks(text,{size:76,width:680});
 assert.ok(chunks.length>1);assert.deepEqual(chunks.join(' ').split(/\s+/u),text.split(/\s+/u));
 for(const chunk of chunks){assert.ok(subtitleLayoutAtSize(chunk,76,680).lines<=2);assert.ok(!/\s(?:и|а|но)$/iu.test(chunk),'prefer cutting before a dangling conjunction');}
});
test('Russian page phrase at the sample subtitle size uses conservative two-line chunks',()=>{
 const phrase='Он находит нужную страницу', chunks=splitSubtitleChunks(phrase,{size:96,width:812,maxLines:2});
 assert.ok(chunks.length>1,`${phrase} must split when its estimated 96px layout exceeds two lines`);
 assert.deepEqual(chunks.join(' ').split(/\s+/u),phrase.split(/\s+/u));
 assert.ok(chunks.every(chunk=>subtitleLayoutAtSize(chunk,96,812).lines<=2));
 const sample=splitSubtitleChunks(`${phrase} и показывает кнопку заказа.`,{size:96,width:812,maxLines:2,safety:.9});
 assert.equal(sample[0],'Он находит нужную');
 assert.equal(sample[1],'страницу');
 const html=subtitleHtml({text:phrase,duration:4},{subtitle:{mode:'subtitle'}},1080,1920,'9:16');
 const initialHeight=Number(html.match(/class="pdx-subtitle" style="[^"]*height:(\d+(?:\.\d+)?)px/)[1]);
 const safeHeight=Number(html.match(/data-fit-height="(\d+)"/)[1]);
 assert.ok(safeHeight>initialHeight,'the rendered plate can grow to contain font-metric overflow');
});
test('caption chunks keep numeric phrases and short grammatical links intact',()=>{
 const text='Например, отвечает за 40 секунд, даже ночью. Сотрудник принимает 12 заявок и помогает 3 раза в день.';
 const chunks=splitSubtitleChunks(text,{size:76,width:420});
 assert.equal(chunks.join(' '),text);
 for(const phrase of ['40 секунд','12 заявок','3 раза'])assert.ok(chunks.some(chunk=>chunk.includes(phrase)),`${phrase} must stay together`);
 assert.ok(chunks.every(chunk=>!/(?:^|\s)(?:и|а|но|за|на|в|к|с|по|для|от|до)$/iu.test(chunk)));
 const ending=splitSubtitleChunks('Так сайт помогает клиентам, а команда тратит время на сложные задачи.',{size:77,width:820});
 assert.ok(ending.at(-1).includes('сложные задачи.'),`avoid a one-word trailing chunk: ${ending.join(' | ')}`);
});
test('visual pacing detects numeric facts, omits empty camera callouts, and schedules phrase-bound callouts at a readable cadence',()=>{
 assert.deepEqual(detectVideoNumbers('До 25%, €1,200 и 2026 года'),['25%','€1,200','2026 года']);
 const beats=scheduleVisualBeats('Сейчас 25 процентов и важная перемена',8,2);
 assert.equal(beats[0].start,0);assert.equal(beats[0].type,'number');assert.equal(beats[0].text,'25 процентов');
 assert.ok(beats.filter(x=>x.text).every(x=>x.chunk.includes(x.text)));
 assert.ok(beats.every(x=>x.type!=='camera'&&x.text));
 assert.deepEqual(scheduleVisualBeats('Новые объекты важны',7,3,{numberCallouts:false,keywordCallouts:false}),[]);
});
test('multi-phrase callouts belong to exact chunks and never show the camera indicator',()=>{
 const script='Сотрудник отвечает на сайте. За 40 секунд он открывает чат на экране. Он принимает 12 заявок и сохраняет письмо.';
 const beats=scheduleVisualBeats(script,12,2), visible=[...beats].sort((a,b)=>a.start-b.start);
 assert.ok(visible.every(row=>row.end>row.start));
 for(const row of visible)if(row.text)assert.ok(row.chunk.toLocaleLowerCase().includes(row.text.toLocaleLowerCase()),`${row.text} must occur in ${row.chunk}`);
 for(let index=1;index<visible.length;index++)assert.ok(visible[index].start-visible[index-1].start>=1.79,'callouts must be spaced about two seconds apart');
 assert.ok(visible.every(row=>row.type!=='camera'&&row.text));
 assert.ok(visible.some(row=>row.type==='number'&&row.text==='40 секунд'));
 assert.ok(visible.some(row=>row.type==='keyword'&&row.text==='письмо'));
 assert.ok(visible.some(row=>row.type==='number'&&row.text==='12 заявок'));
});
test('every numeric phrase receives its own phrase-bound callout',()=>{
 const beats=scheduleVisualBeats('За 40 секунд он принимает 12 заявок и повторяет 3 раза.',7,2);
 assert.deepEqual(beats.filter(row=>row.type==='number').map(row=>row.text),['40 секунд','12 заявок','3 раза']);
});
test('numeric bursts use adjacent non-overlapping slots inside a short chunk',()=>{
 const beats=scheduleVisualBeats('1 и 2',2,2).filter(row=>row.type==='number');
 assert.deepEqual(beats.map(row=>[row.start,row.end,row.text]),[[0,1,'1'],[1,2,'2']]);
});
test('video style preset selection sets its advertised interval and callout toggles',async()=>{
 const source=await fs.readFile(new URL('../../../public_html/app/video-styles.js',import.meta.url),'utf8'),fields={
  'visual_pacing.interval':{type:'number',value:'2'},'visual_pacing.number_callouts':{type:'checkbox',checked:true},'visual_pacing.object_cutaways':{type:'checkbox',checked:true}
 };let change;
 const preset={addEventListener:(event,handler)=>{if(event==='change')change=handler;}},document={
  addEventListener(){},querySelector(selector){return selector==='[data-style-path="visual_pacing.preset"]'?preset:fields[selector.split('"')[1]]||null;},querySelectorAll(){return[];},getElementById(){return null;}
 };
 vm.runInNewContext(source,{window:{t:text=>text},document,fetch:()=>{},performance:{now:()=>0},requestAnimationFrame:()=>1});
 for(const [value,interval] of [['calm','3'],['standard','2'],['energetic','1.5']]){
  change({target:{value}});assert.equal(Number(fields['visual_pacing.interval'].value),Number(interval));
  assert.equal(fields['visual_pacing.number_callouts'].checked,value!=='calm'&&value!=='off');
  assert.equal(fields['visual_pacing.object_cutaways'].checked,value!=='calm'&&value!=='off');
 }
});
test('standard pacing adds animated two-line captions and brand-colored numeric callouts while off stays legacy',()=>{
 const base={subtitle:{mode:'subtitle',highlight_color:'#ffcc00'},visual_pacing:{preset:'standard',interval:2,number_callouts:true,object_cutaways:true}};
 const html=subtitleHtml({text:'За 2 года появилось 40 новых возможностей для команды.',duration:6},base,1080,1920,'9:16');
 assert.match(html,/pdx-caption-chunk/);assert.match(html,/pdx-visual-beat/);assert.match(html,/data-number="2 года"/);assert.match(html,/data-start=/);assert.match(html,/#ffcc00/);
 assert.match(html,/font-weight:800/);assert.match(html,/background:rgba\(0,0,0,0\.65\)/);assert.doesNotMatch(html,/↗/);
 const cutaway=subtitleHtml({text:'Сообщение пришло ночью.',duration:4,visual_asset_data:'data:image/jpeg;base64,AA=='},base,1080,1920,'9:16');
 assert.match(cutaway,/<img class="pdx-zoom-punch" src="data:image\/jpeg;base64,AA=="/);assert.doesNotMatch(cutaway,/<span>сообщение<\/span>/iu);
 assert.match(cutaway,/pdx-zoom-punch/);assert.match(cutaway,/\.pdx-visual-beat\[data-kind="keyword"\]\{left:0;right:0;top:0;width:100%;height:100%/);assert.match(cutaway,/transform:scale\(1\.8\)/);
 const old=subtitleHtml({text:'A legacy sentence',duration:4},{subtitle:{mode:'subtitle'}},1080,1920,'9:16');assert.doesNotMatch(old,/pdx-caption-chunk/);
});
test('keyword beats remain text-only when a scene has no eligible still image',()=>{
 const html=subtitleHtml({text:'Сообщение пришло ночью.',duration:4},{visual_pacing:{preset:'standard',interval:2,object_cutaways:true},subtitle:{mode:'subtitle'}},1080,1920,'9:16');
 assert.match(html,/data-kind="keyword"/);assert.match(html,/<span>сообщение<\/span>/iu);assert.doesNotMatch(html,/<img class="pdx-zoom-punch"/);
});
test('subtitle markup honors configured text, plate color, and opacity',()=>{
 const html=subtitleHtml({text:'Plain caption',duration:3},{subtitle:{mode:'subtitle',text_color:'#22aa55',box_color:'#123456',box_opacity:.25}},1080,1920,'9:16');
 assert.match(html,/background:rgba\(18,52,86,0\.25\)/);assert.match(html,/color:#22aa55/);
});
test('pacing-off captions do not apply fallback highlights unless auto highlighting is enabled',()=>{
 const plain=subtitleHtml({text:'A very meaningful number 42 appears here.',duration:4},{subtitle:{mode:'subtitle',highlight_color:'#ffc400',auto_highlight_words:false}},1080,1920,'9:16');
 const enabled=subtitleHtml({text:'A very meaningful number 42 appears here.',duration:4},{subtitle:{mode:'subtitle',highlight_color:'#ffc400',auto_highlight_words:true}},1080,1920,'9:16');
 assert.doesNotMatch(plain,/color:#ffc400/);assert.match(enabled,/color:#ffc400/);
});
test('hook delay shifts caption chunks and distributes only the remaining scene time',()=>{
 const text='One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.';
 const html=subtitleHtml({text,duration:6,subtitle_delay:2},{visual_pacing:{preset:'standard',interval:2},subtitle:{mode:'subtitle'}},1080,1920,'9:16');
 const rows=[...html.matchAll(/animation:captionChunk ([\d.]+)s linear ([\d.]+)s forwards/g)].map(match=>({duration:Number(match[1]),start:Number(match[2])}));
 assert.ok(rows.length>1);assert.equal(rows[0].start,2);assert.ok(Math.abs(rows.reduce((sum,row)=>sum+row.duration,0)-4)<.01);assert.ok(Math.abs(rows.at(-1).start+rows.at(-1).duration-6)<.01);
});
test('letter reveal timing is divided across animated characters rather than words',()=>{
 const html=subtitleHtml({text:'Letters reveal across five separate words.',duration:4},{text_animation:'letters',subtitle:{mode:'subtitle'}},1080,1920,'9:16');
 const delays=[...html.matchAll(/animation:reveal 1ms ([\d.]+)s/g)].map(match=>Number(match[1]));
 assert.ok(delays.length>20);assert.ok(Math.max(...delays)<3.2);
});
test('Chromium numeric callouts retain the complete phrase throughout animation',async()=>{
 const el={dataset:{start:'1',end:'3',number:'40 секунд'},textContent:'40 секунд'};
 const previous=globalThis.document;globalThis.document={querySelectorAll:selector=>selector==='.pdx-visual-beat[data-number]'?[el]:[]};
 try{await seekAllToTime({evaluate:async(fn,t)=>fn(t)},1.33);assert.equal(el.textContent,'40 секунд');await seekAllToTime({evaluate:async(fn,t)=>fn(t)},2);assert.equal(el.textContent,'40 секунд');}
 finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
});
test('FFmpeg style fallback emits timed caption chunks and static numeric callouts',()=>{
 const ass=buildStaticStyleAss({text:'After 2 years, 40 percent of viewers notice the change.',duration:6},{title:{},text_animation:'all',subtitle:{mode:'subtitle',pixel_size:76,auto_size:false,highlight_color:'#ffcc00'},visual_pacing:{preset:'standard',interval:2,number_callouts:true,object_cutaways:true}},'9:16');
 assert.match(ass,/40 percent/);assert.doesNotMatch(ass,/↗/);
});
test('FFmpeg subtitle plates use configured text, background color, and opacity',()=>{
 const ass=buildStaticStyleAss({text:'Configured colors',duration:3},{title:{},text_animation:'all',subtitle:{mode:'subtitle',text_color:'#22aa55',box_color:'#123456',box_opacity:.25,pixel_size:76,auto_size:false}},'9:16');
 assert.match(ass,/Style: Default,[^\n]*,&H0055AA22,[^\n]*,&HBF563412,/i);
});
test('FFmpeg keyword beats render as text when no still cutaway is available',()=>{
 const ass=buildStaticStyleAss({text:'Сообщение пришло ночью.',duration:4},{title:{},text_animation:'all',subtitle:{mode:'subtitle',pixel_size:76,auto_size:false},visual_pacing:{preset:'standard',interval:2,object_cutaways:true}},'9:16');
 assert.match(ass,/Dialogue: 3,[^\n]*сообщение/iu);
});
test('FFmpeg caption chunks begin after the hook and end at the scene boundary',()=>{
 const ass=buildStaticStyleAss({text:'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.',duration:6},{title:{},text_animation:'all',subtitle:{mode:'subtitle',pixel_size:76,auto_size:false},visual_pacing:{preset:'standard',interval:2}},'9:16',{subtitleDelay:2});
 const rows=[...ass.matchAll(/^Dialogue: 0,([^,]+),([^,]+),Default,/gmu)].map(match=>({start:match[1],end:match[2]}));
 assert.ok(rows.length>1);assert.match(rows[0].start,/^0:00:02\./);assert.match(rows.at(-1).end,/^0:00:06\./);
});
test('AI Worker captions stay in one size, whole words and above the player controls',()=>{
 const style={subtitle:{mode:'box',max_words_per_line:6},text_box_offset_top:15.1,text_box_offset_right:7.4,text_box_offset_bottom:4.7,text_box_offset_left:7.4,visual_pacing:{preset:'off'}};
 const attr=(html,name)=>html.match(new RegExp(`data-fit-${name}="([^"]*)"`))[1];
 for(const text of ['Разработчик хотел удалить предустановленные приложения и изменить интерфейс телевизора.','Телевизор работает на Android TV.','Как понять, что у мужчины низкий тестостерон?']){
  const html=subtitleHtml({text,duration:4},style,1080,1920,'9:16',text,{fontScale:1.5});
  assert.equal(Number(attr(html,'fixed-size')),84,'every sentence starts from the same 56 px × 1.5');
  assert.equal(attr(html,'scale'),'1.5');
  assert.ok(1920*.151+Number(attr(html,'height'))<=1920*.72+1,'the plate ends above the caption and buttons of the player');
  assert.equal(JSON.parse(attr(html,'chunks').replaceAll('&quot;','"')).join(' '),text);
  assert.doesNotMatch(html,/<br>/,'no forced line breaks inside the enlarged phrase');
 }
 const one=splitSubtitleChunks('Разработчик хотел удалить предустановленные приложения.',{size:84,width:812,maxLines:6,safety:.9,longWordOwnLine:true});
 assert.equal(one.length,1,'a long word takes its own line and does not cut the phrase into single words');
});
test('AI Worker caption: a short phrase grows 1.5 times, a long word shrinks the size instead of being broken',async()=>{
 const run=async(text,fixed,scale)=>{
  const box={style:{top:'290px'}},el={dataset:{fitMax:'108',fitMin:'77',fitFixedSize:String(fixed),fitScale:String(scale),fitHeight:'1090',fitBaseHeight:'1540',fitPad:'43',fitFont:'Roboto Condensed',fitWords:'6',fitText:text,fitChunks:JSON.stringify([text])},style:{cssText:'line-height:1.09;font-size:84px',fontFamily:'Arial'},clientWidth:810,parentElement:box,innerText:text,textContent:text};
  const previous=globalThis.document;let probe;
  const px=()=>Number.parseFloat(probe.style.fontSize),em=()=>probe.style.fontFamily.includes('Condensed')?.45:.56;
  globalThis.document={querySelector:()=>el,createElement:tag=>{
   if(tag==='div'){probe={style:{},clientWidth:810,appendChild(){},get scrollHeight(){return Math.ceil(text.length*px()*em()/810)*px()*1.09;},getBoundingClientRect(){return{height:this.scrollHeight};}};return probe;}
   return {style:{},textContent:'',get offsetWidth(){return this.textContent.length*px()*em();},offsetTop:0};
  },createTextNode:value=>({textContent:value}),body:{appendChild(){},removeChild(){}},fonts:{load:async()=>[]}};
  try{const result=await fitSubtitleText();return{...result,family:el.style.fontFamily};}finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
 };
 for(const text of ['Телевизор работает на Android TV.','Удалить предустановленные приложения, электроэнцефалография.','Где ответ?'])assert.equal((await run(text,84,1.5)).family,'Arial','one face in every caption of the video');
 assert.equal((await run('Где ответ?',84,1.5)).size,162,'108 px × 1.5');
 assert.equal((await run('Разработчик включил отладку через USB и изменил разрешения на телевизоре.',84,1.5)).size,84,'56 px × 1.5');
 const long=await run('Удалить предустановленные приложения, электроэнцефалография.',84,1.5);
 assert.ok(long.size>=56&&'электроэнцефалография.'.length*long.size*.56<=810,'the longest word fits whole');
 assert.equal(long.overflow,false);
});
test('enlarged captions stay in one chest zone: under the face, above the player controls, left of its buttons',()=>{
 const style={subtitle:{mode:'box',position:'bottom'},text_box_offset_top:15.1,text_box_offset_right:7.4,text_box_offset_left:7.4};
 const texts=['Как понять, что у мужчины низкий тестостерон?','Разработчик хотел удалить предустановленные приложения и изменить интерфейс телевизора.'];
 const zone=subtitleZone(texts,style,1080,1920,1.5);
 assert.ok(zone.top>=1920*.44&&zone.top<=1920*.56);assert.ok(zone.bottom<=1920*.78);assert.ok(zone.right>=13.5);
 for(const text of texts){
  const html=subtitleHtml({text,duration:4,text_animation:'letters'},style,1080,1920,'9:16',text,{fontScale:1.5,zone});
  assert.match(html,new RegExp(`top:${zone.top}px`),'the plate does not jump between scenes');
  const box=html.match(/class="pdx-subtitle" style="[^"]*left:(\d+)px;top:(\d+)px;width:([\d.]+)px/);
  assert.ok(Number(box[1])+Number(box[3])<=1080*.866);
  assert.ok(Number(box[2])+Number(html.match(/data-fit-height="([\d.]+)"/)[1])<=1920*.78+1);
 }
 assert.ok(subtitleZone(['Коротко.'],style,1080,1920,1.5).top>zone.top-1,'short videos sit lower');
 assert.equal(subtitleZone(texts,{...style,subtitle:{position:'top'}},1080,1920,1.5),null);
 assert.equal(subtitleZone(texts,style,1920,1080,1.5),null);
 assert.equal(subtitleZone(texts,style,1080,1920,1),null);
});
test('words carry their reveal time so that the plate grows with them; parts of a long phrase are even',()=>{
 const text='Люди начали менять программы на своих устройствах с помощью обычных запросов к ИИ и каждый день делают это быстрее.',style={subtitle:{mode:'box',position:'bottom'}};
 const html=subtitleHtml({text,duration:6,text_animation:'letters'},style,1080,1920,'9:16',text,{fontScale:1.5});
 const times=[...html.matchAll(/data-word-at="([\d.]+)"/g)].map(x=>Number(x[1]));
 assert.equal(times.length,text.split(' ').length);assert.ok(times.every((x,i)=>!i||x>=times[i-1]));assert.ok(times.at(-1)<6);
 const chunks=JSON.parse(html.match(/data-fit-chunks="([^"]*)"/)[1].replaceAll('&quot;','"'));
 assert.equal(chunks.join(' '),text);assert.ok(chunks.every(x=>x.split(' ').length>=3),'no leftover word');
});
test('AI Worker static subtitle render keeps the scaled pixel size across long text chunks',()=>{
 const text='A long subtitle remains complete and readable in every final frame. '.repeat(5).trim();
 const ass=buildStaticStyleAss({text,duration:12},{title:{},text_animation:'all',subtitle:{mode:'subtitle',pixel_size:76,auto_size:false}},'9:16',{fontScale:1.5});
 const sizes=[...ass.matchAll(/^Dialogue: 0,[^\n]*,,\{\\fs(\d+)\}/gmu)].map(match=>Number(match[1]));
 assert.ok(sizes.length>1,'long text is split across subtitle entries instead of shrinking');
 assert.ok(sizes.every(size=>size===114&&size>=AI_WORKER_TEXT_SUBTITLE_MIN_PX));
});
test('extensionless still image assets are recognized from their bytes for cutaways',async()=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'aiworker-video-beat-')),assetPath=path.join(folder,'asset-1');
 try{await fs.writeFile(assetPath,Buffer.from([0xff,0xd8,0xff,0x00]));assert.match(await readVisualAssetData(assetPath),/^data:image\/jpeg;base64,/);}
 finally{await fs.rm(folder,{recursive:true,force:true});}
});
test('automatic subtitle plate is fitted once to the longest scene and stays identical for every scene and frame',async()=>{
 const scenes=[{text:'Short scene.'},{text:'The longest scene has several words that need to fit inside the fixed subtitle plate.'}];
 const fitText=longestSubtitleText(scenes);assert.equal(fitText,scenes[1].text);
 const measure=async(scene,animation)=>{
  const html=subtitleHtml({...scene,duration:4,text_animation:animation},{text_animation:animation,subtitle:{mode:'subtitle'}},1080,1920,'9:16',fitText);
  assert.ok(html.includes(`data-fit-text="${fitText}"`));
  const box={style:{},get offsetTop(){return Number.parseFloat(this.style.top)||500;},get offsetHeight(){return Number.parseFloat(this.style.height)||320;}};
  const el={dataset:{fitMax:'100',fitMin:'20',fitHeight:'280',fitPad:'10',fitFont:'Roboto Condensed',fitWords:'12',fitText},style:{cssText:'',fontFamily:'Arial',fontSize:'96px'},clientWidth:400,parentElement:box,innerText:scene.text,textContent:scene.text};
  let probe;
  const createElement=tag=>{
   if(tag==='div'){
    probe={style:{},clientWidth:400,nodes:[],appendChild(node){this.nodes.push(node);},get textContent(){return this.nodes.map(node=>node.textContent).join('');}};
    Object.defineProperty(probe,'scrollHeight',{get(){const size=parseFloat(probe.style.fontSize)||96,factor=String(probe.style.fontFamily).includes('Roboto Condensed') ? 0.45 : 0.58;return probe.textContent.split('\n').reduce((total,line)=>{let rows=1,width=0;for(const word of line.split(/\s+/).filter(Boolean)){const wordWidth=[...word].length*size*factor;if(width&&width+size*.32+wordWidth>400){rows++;width=wordWidth;}else width+= (width?size*.32:0)+wordWidth;}return total+rows*size*1.09;},0);}});
    return probe;
   }
   return {tagName:tag,textContent:tag==='br'?'\n':'',style:{},get offsetWidth(){const size=parseFloat(probe.style.fontSize)||96,factor=String(probe.style.fontFamily).includes('Roboto Condensed') ? 0.45 : 0.58;return [...this.textContent].length*size*factor;}};
  };
  const previous=globalThis.document;
  globalThis.document={querySelector:()=>el,createElement,createTextNode:text=>({textContent:text}),body:{appendChild(){},removeChild(){}},fonts:{load:async()=>[]}};
  const plateStyle=html.match(/class="pdx-subtitle" style="([^"]+)"/)[1],property=name=>Number.parseFloat(plateStyle.match(new RegExp(`${name}:([^;]+)`))[1]);
  const rect=()=>({left:property('left'),top:property('top'),width:property('width'),height:Number.parseFloat(box.style.height)});
  let frameRects=[];
  try{for(let frame=0;frame<8;frame++){await fitSubtitleText();frameRects.push(rect());}}finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
  assert.ok(parseFloat(el.style.fontSize)>=20&&parseFloat(el.style.fontSize)<=100);
  assert.ok(probe.scrollHeight<=260,'longest scene text must fit inside the safe plate height');
  assert.ok(parseFloat(box.style.height)<=280);
  return {html,rect:rect(),frameRects};
 };
 const short=await measure(scenes[0],'letters'),long=await measure(scenes[1],'words');
 assert.deepEqual(short.rect,long.rect);
 assert.match(short.html,/animation:reveal/);assert.match(long.html,/animation:reveal/);
 for(const rect of short.frameRects)assert.deepEqual(rect,short.rect);
 for(const rect of long.frameRects)assert.deepEqual(rect,long.rect);
});
test('Chromium line-fragment measurement shrinks a three-line Russian subtitle below the style minimum',async()=>{
 const phrase='Он находит нужную страницу',box={style:{}},wordTops=[];
 const el={dataset:{fitMax:'108',fitMin:'87',fitHeight:'326',fitPad:'43',fitFont:'Roboto Condensed',fitWords:'12',fitText:phrase},style:{cssText:'line-height:1.09;font-size:108px;font-family:Arial'},clientWidth:812,parentElement:box,innerText:phrase,textContent:phrase};
 let probe;
 const document={querySelector:()=>el,createElement:tag=>{
  if(tag==='div'){
   probe={style:{},clientWidth:812,nodes:[],appendChild(node){this.nodes.push(node);},get textContent(){return this.nodes.map(node=>node.textContent).join('');}};
   Object.defineProperty(probe,'scrollHeight',{get(){const size=parseFloat(probe.style.fontSize)||108;return (size>=70?3:2)*size*1.09;}});
   return probe;
  }
  const index=wordTops.length;wordTops.push(index);
  return {textContent:'',style:{},get offsetWidth(){return 180;},getClientRects(){const size=parseFloat(probe.style.fontSize)||108,rows=size>=70?[0,0,1,1,2]:[0,0,0,1,1];return [{top:rows[index]*size*1.09}];}};
 },createTextNode:text=>({textContent:text}),body:{appendChild(){},removeChild(){}},fonts:{load:async()=>[]}};
 const previous=globalThis.document;globalThis.document=document;
 try{await fitSubtitleText();}finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
 assert.ok(parseFloat(el.style.fontSize)<87,'measured three-line layout shrinks below the style target');
 assert.ok(parseFloat(el.style.fontSize)>=56,'font remains above the global readability floor');
});
test('9:16 subtitle plates keep padding, keep their top edge fixed, grow down around long Russian words, and stay inside the safe area',async()=>{
 const previousDocument=globalThis.document,previousHeight=globalThis.innerHeight;globalThis.innerHeight=1920;
 const words=['дополнительно','Предварительное','промежуточным'];
 try{
  for(const word of words){
   const phrase=`${word} ${word} ${word}`,html=subtitleHtml({text:phrase,duration:4},{subtitle:{mode:'subtitle'}},1080,1920,'9:16');
   const plateStyle=html.match(/class="pdx-subtitle" style="([^"]+)"/)[1],value=name=>Number.parseFloat(plateStyle.match(new RegExp(`${name}:([^;]+)`))[1]);
   const outerWidth=value('width'),initialHeight=value('height'),padding=plateStyle.match(/padding:(\d+)px (\d+)px/);
   const padY=Number(padding[1]),padX=Number(padding[2]),innerWidth=outerWidth-padX*2,initialTop=value('top');
   assert.ok(padX>=50&&padY>=40,'the plate has visible horizontal and vertical padding');
   const box={style:{},get offsetTop(){return Number.parseFloat(this.style.top)||initialTop;},get offsetHeight(){return Number.parseFloat(this.style.height)||initialHeight;}};
   const el={dataset:{fitMax:'140',fitMin:'56',fitHeight:String(1920*.96-initialTop),fitPad:String(padY),fitFont:'Roboto Condensed',fitWords:'12',fitText:phrase},style:{cssText:'',fontFamily:'Arial',fontSize:'140px'},clientWidth:innerWidth,parentElement:box,innerText:phrase,textContent:phrase};
   let probe;
   const createElement=tag=>{
    if(tag==='div'){
     probe={style:{},clientWidth:innerWidth,nodes:[],appendChild(node){this.nodes.push(node);},get textContent(){return this.nodes.map(node=>node.textContent).join('');}};
     Object.defineProperty(probe,'scrollHeight',{get(){const size=parseFloat(probe.style.fontSize)||140,factor=String(probe.style.fontFamily).includes('Roboto Condensed')?.45:.58;return probe.textContent.split('\n').reduce((total,line)=>{let lines=1,lineWidth=0;for(const item of line.split(/\s+/).filter(Boolean)){const wordWidth=[...item].length*size*factor;if(lineWidth&&lineWidth+size*.32+wordWidth>innerWidth){lines++;lineWidth=wordWidth;}else lineWidth+=(lineWidth?size*.32:0)+wordWidth;}return total+lines*size*1.09;},0);}});
     return probe;
    }
    return {tagName:tag,textContent:tag==='br'?'\n':'',style:{},get offsetWidth(){const size=parseFloat(probe.style.fontSize)||140,factor=String(probe.style.fontFamily).includes('Roboto Condensed')?.45:.58;return [...this.textContent].length*size*factor;}};
   };
   globalThis.document={querySelector:()=>el,createElement,createTextNode:text=>({textContent:text}),body:{appendChild(){},removeChild(){}},fonts:{load:async()=>[]}};
   const rects=[];
   for(let frame=0;frame<6;frame++){await fitSubtitleText();rects.push({top:Number.parseFloat(box.style.top),height:Number.parseFloat(box.style.height),size:Number.parseFloat(el.style.fontSize)});}
   const result=rects[0],safeTop=1920*.04,safeBottom=1920*.96,factor=String(el.style.fontFamily).includes('Roboto Condensed')?.45:.58;
   assert.ok(result.height>=initialHeight||result.size<140,`${word}: plate grows or the measured font shrinks to fit`);
   assert.ok(result.height>=probe.scrollHeight+padY*2-1,`${word}: top and bottom padding remain inside the plate`);
   assert.ok([...word].length*result.size*factor<=innerWidth,`${word}: the longest word fits between left and right padding`);
   assert.ok(Number.isNaN(result.top),`${word}: the plate top is never moved`);
   assert.ok(initialTop>=safeTop&&initialTop+result.height<=safeBottom,`${word}: expanded plate stays within the 9:16 safe area`);
   for(const rect of rects)assert.deepEqual(rect,result,'plate geometry is stable on every captured frame');
  }
 }finally{if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;if(previousHeight===undefined)delete globalThis.innerHeight;else globalThis.innerHeight=previousHeight;}
});
test('account-style subtitles stay hidden until the hook beat finishes',()=>{
 const html=subtitleHtml({text:'Opening caption',duration:3,subtitle_delay:1.6},{subtitle:{mode:'subtitle',position:'bottom',pixel_size:76,box_opacity:.82}},1080,1920,'9:16');
 assert.match(html,/@keyframes subtitleEntry/);assert.match(html,/animation:subtitleEntry 1ms 1\.6s step-end both/);
});
test('configured stock order is used',async()=>{
 const tried=[];await findSceneAsset(async p=>{tried.push(p);return null;},{order:['unsplash_photo','pexels_video']});assert.deepEqual(tried,['unsplash_photo','pexels_video']);
});

test('legacy explicit appearance overrides coexist with granular style patches',()=>{
 const result=resolveVideoStyle({font_size:80,font_color:'#ff0000',subtitle_style:'reveal',style_overrides_json:'{"subtitle":{"text_color":"#00ff00"}}'},{4:style});
 assert.equal(result.settings.subtitle.pixel_size,80);assert.equal(result.settings.subtitle.text_color,'#00ff00');assert.equal(result.settings.text_animation,'words');
});
test('speech formatting preserves supplied breaks and applies plugin punctuation pauses',async()=>{
 const {finalizeSpeechText}=await import('./video-style.mjs');
 assert.equal(finalizeSpeechText('Белки: это — белки.','белкИ'),'Белк+и: <break time="100ms"/> это — <break time="200ms"/> белк+и.');
 assert.equal(finalizeSpeechText('Тест: <break time="500ms"/> далее.'),'Тест: <break time="500ms"/> далее.');
});
test('audio archive is a valid ZIP with CRC checked by the standard reader',async()=>{
 const {createSpeechZip}=await import('./video-render-node.mjs');const {spawnSync}=await import('node:child_process');
 const zip=createSpeechZip([{name:'scene-001.mp3',bytes:Buffer.from('sample audio')},{name:'scenes.json',bytes:'[]'}]);
 const check=spawnSync('python3',['-c','import sys,zipfile,io; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; assert z.read("scene-001.mp3")==b"sample audio"'],{input:zip});
 assert.equal(check.status,0,check.stderr.toString());assert.throws(()=>createSpeechZip([{name:'../escape',bytes:''}]));
});
test('production render refuses silent degradation when Chromium is absent',async()=>{
 const {renderVideo}=await import('./video-render-node.mjs');
 await assert.rejects(()=>renderVideo({scenes:[{text:'Text',duration:1,asset:{path:'/unused'}}],format:'1:1',settings:{brandStyle:style},workspace:{resolve:()=>'/unused'}}),/Chromium/);
});

test('plugin automatic text size, explicit manual lines, font import and first embedded scene animation',async()=>{
 const {guessTextSize,sceneTextAnimation}=await import('./video-style.mjs');
 assert.equal(guessTextSize(''),26);assert.equal(guessTextSize('a'.repeat(27)),33);assert.equal(guessTextSize('a'.repeat(54)),26);assert.equal(guessTextSize('a'.repeat(145)),24);
 const html=subtitleHtml({text:'One\n\nTwo',duration:3},{subtitle:{font:'Lobster',mode:'box'}},1080,1920,'9:16');
 assert.match(html,/<br> <br>/);assert.match(html,/fonts.googleapis.com/);assert.match(html,/font-size:108px/);
 assert.equal(sceneTextAnimation({audio_path:'/voice.mp3'},{text_animation:'words'},0),'all');
 assert.equal(sceneTextAnimation({keep_original_audio:true},{text_animation:'letters'},0),'letters');
 assert.equal(sceneTextAnimation({},{text_animation:'words'},1),'words');
});

test('kinetic overlay params cannot inherit caption text or a subtitle settings object',async()=>{
 const {titleOverlayParams}=await import('./video-templates.mjs');
 const scene={text:'Caption must not repeat',subtitle:{mode:'subtitle'},title_text:'Separate heading'};
 const html=animationHtml('kinetic_title',titleOverlayParams(scene));
 assert.match(html,/<h1><span class="title-fit"[^>]*>Separate heading<\/span><\/h1><small><\/small>/);assert.ok(!html.includes('Caption must not repeat'));assert.ok(!html.includes('[object Object]'));
 assert.equal(titleOverlayParams({text:'Only captions'}).text,'');
});

test('fitSubtitleText runs alone in the page: it calls no helper of this module', () => {
  assert.doesNotMatch(String(fitSubtitleText), /wrapSubtitleWords|longestSubtitleText|subtitleHtml/);
});
test('a phrase too long for the plate even at the minimum size takes the minimum, not the maximum', () => {
  const text = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
  const r = computeSubtitleAutoSize(text, { width: 1080, height: 1920, boxHeight: 600, maxSize: 140, minSize: 56 });
  assert.equal(r.size, 56); assert.equal(r.overflow, true);
});
