import fs from 'node:fs'
import path from 'node:path'
import {run,here} from './integrations.mjs'
import {vaultPath} from './vault.mjs'
export const desktop=process.platform==='win32'&&!process.env.SLID_EC2
export function drives(){
 if(!desktop)return {}
 const roots={}
 for(const letter of ['G',...'DEFGHIJKLMNOPQRSTUVWXYZ'.replace('G','')]){
  const base=letter+':\\'
  if(fs.existsSync(base+'My Drive')){
   roots.drive=base+'My Drive'
   if(fs.existsSync(base+'Shared drives'))roots.shared=base+'Shared drives'
   break
  }
 }
 return roots
}
export async function chooseFolder(source){
 if(!desktop)throw Error('Open the desktop version to access Windows folders.')
 if(source==='home')return here
 if(['drive','shared'].includes(source)){
  const dir=drives()[source]
  if(!dir)throw Error('Google Drive is unavailable. Check Drive for desktop.')
  return dir
 }
 if(source!=='pc')throw Error('Choose a folder source.')
 const script="[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object Windows.Forms.FolderBrowserDialog; $d.Description='Open a trusted folder in Slid Code'; $d.ShowNewFolderButton=$true; $w=New-Object Windows.Forms.Form; $w.TopMost=$true; if($d.ShowDialog($w) -eq 'OK'){[Console]::Write($d.SelectedPath)}; $d.Dispose(); $w.Dispose()"
 const selected=(await run('powershell.exe',['-NoProfile','-STA','-Command',script],here,'',180000)).trim()
 if(!selected)return null
 const dir=fs.realpathSync(selected)
 const relative=path.relative(vaultPath,dir)
 if(!relative||!relative.startsWith('..')&&!path.isAbsolute(relative))throw Error('The vault is not a workspace.')
 return dir
}
