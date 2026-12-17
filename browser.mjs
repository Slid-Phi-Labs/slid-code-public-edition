import {chromium} from 'playwright-core'
import {useSecret} from './vault.mjs'
function safeURL(raw){
 if(typeof raw!=='string'||!/^https?:\/\//i.test(raw))throw Error('Choose a public HTTP or HTTPS page including the protocol.')
 const u=new URL(raw)
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||/^(localhost|127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[|.*\.local$)/i.test(u.hostname))throw Error('Choose a public HTTP or HTTPS page.')
 return u
}
export function browserDriver(){
 let browser,page,timer,busy=false,privateMode=false
 async function close(){
  clearTimeout(timer)
  const old=browser;browser=page=null;privateMode=false
  await old?.close().catch(()=>{})
 }
 async function launch(){
  if(page&&!page.isClosed())return
  await close()
  browser=await chromium.launch({headless:true,channel:process.platform==='win32'?'msedge':undefined,chromiumSandbox:process.platform!=='win32',args:['--disable-background-networking']})
  const ctx=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',permissions:[]})
  await ctx.route('**/*',route=>{
   try{safeURL(route.request().url())}catch{return route.abort()}
   return route.continue()
  })
  page=await ctx.newPage()
  ctx.on('page',p=>{if(p!==page)p.close().catch(()=>{})})
  page.setDefaultTimeout(8500)
 }
 async function act(a,manual=false){
  if(busy)throw Error('Browser is busy.')
  if(!manual&&(privateMode||a.action==='password'))throw Error('Private browser session. Close it before agent control.')
  busy=true
  try{
   if(a.action==='close'){await close();return {closed:true}}
   if(a.action==='open')safeURL(a.url)
   else if(!page||page.isClosed())throw Error('Open a page first.')
   await launch()
   clearTimeout(timer);timer=setTimeout(close,15*60*1000);timer.unref()
   if(a.action==='open')await page.goto(a.url,{waitUntil:'domcontentloaded',timeout:25000})
   else if(a.action==='back')await page.goBack({waitUntil:'domcontentloaded'})
   else if(a.action==='password'){
    const origin=safeURL(page.url()).origin
    if(origin!==a.origin)throw Error('Site changed. Check the current page.')
    privateMode=true
    await useSecret(a.id,'password',origin,async value=>{
     const filled=await page.evaluate(({origin,value})=>{
      if(location.origin!==origin)return false
      const fields=[...document.querySelectorAll('input[type=password]')].filter(e=>e.getClientRects().length&&!e.disabled&&!e.readOnly)
      if(fields.length!==1)return false
      const field=fields[0]
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value)
      field.dispatchEvent(new Event('input',{bubbles:true}))
      field.dispatchEvent(new Event('change',{bubbles:true}))
      return true
     },{origin,value})
     if(!filled)throw Error('Expected one visible password field on the saved site.')
    })
   }else if(['click','fill','press'].includes(a.action)){
    if(typeof a.target!=='string'||!a.target.trim())throw Error('Enter a visible label or text.')
    const exact={exact:true}
    const locator=a.action==='click'?page.getByText(a.target,exact).or(page.getByRole('button',{name:a.target,exact:true})).or(page.getByRole('link',{name:a.target,exact:true})):page.getByLabel(a.target,exact).or(page.getByPlaceholder(a.target,exact))
    if(a.action==='click')await locator.first().click()
    else{
     if(await locator.first().evaluate(e=>e.type==='password'||e.autocomplete?.includes('password')))throw Error('Use the vault for passwords.')
     if(a.action==='fill')await locator.first().fill(String(a.text??'').slice(0,4000))
     else if(['Enter','Tab','Escape','ArrowDown','ArrowUp'].includes(a.key))await locator.first().press(a.key)
     else throw Error('Unsupported key.')
    }
   }else if(a.action!=='inspect')throw Error('Unknown browser action.')
   await page.waitForLoadState('domcontentloaded').catch(()=>{})
   const u=safeURL(page.url())
   const snapshot=await page.evaluate(()=>({
    title:document.title.slice(0,180),text:document.body.innerText.slice(0,6000),
    controls:[...document.querySelectorAll('button,a[href],input,textarea,select,[role=button]')].filter(e=>e.getClientRects().length).slice(0,65).map(e=>({type:e.type||e.tagName,label:(e.labels?.[0]?.innerText||e.getAttribute('aria-label')||e.placeholder||e.innerText||'').trim().slice(0,100)}))
   }))
   return {origin:u.origin,privateMode,...snapshot}
  }catch(e){
   if(/^(Choose a public|Private browser|Open a page|Expected one|Vault entry|Site changed|Use the vault|Enter a visible)/.test(e.message))throw e
   if(/Executable doesn't exist|not found at|distribution.*not found/i.test(e.message))throw Error('Microsoft Edge was not found. Install Edge and retry.')
   const code=e.message.match(/net::ERR_[A-Z_]+/)?.[0]
   if(code)throw Error('Navigation failed ('+code+'). Check the address and network.')
   if(e.name==='TimeoutError')throw Error(a.action==='open'?'Page did not load within 25 seconds.':'No matching control became available. Inspect the page again.')
   throw Error('Browser '+a.action+' failed. Inspect the current page before retrying.')
  }finally{busy=false}
 }
 return {act,close}
}
