import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier,context,next){
    return specifier==='rapp' ? {url:new URL('./rapp.mjs',import.meta.url).href,shortCircuit:true} : next(specifier,context)
  }
})
