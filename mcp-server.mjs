// Expose this agent's read-only project context to MCP clients over stdio.
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {z} from 'zod'
import {workspace} from './workspace.mjs'
if(!process.argv[2])throw Error('Pass an explicit project directory')
const ws=workspace(process.argv[2])
const server=new McpServer({name:'slid-code-workspace',version:'0.1.0'})
const text=value=>({content:[{type:'text',text:value}]})
server.registerTool('files',{description:'List project files',inputSchema:{}},async()=>text(ws.list().join('\n')))
server.registerTool('read',{description:'Read a project text file',inputSchema:{file:z.string()}},async({file})=>text(ws.read(file)))
await server.connect(new StdioServerTransport())
