const runtime = new URL('../runtime/',self.location.href).href;
let engine;
async function load() {
  importScripts(runtime+'pyodide.js');
  const py=await loadPyodide({indexURL:runtime});
  const [source]=await Promise.all([fetch('./registration.py').then(r=>{
    if(!r.ok) throw new Error('无法加载配准程序。'); return r.text();
  }),py.loadPackage(['numpy','opencv-python'])]);
  py.FS.writeFile('/home/pyodide/registration.py',source);
  py.runPython('import json\nfrom registration import register_camera');
  return py;
}
self.onmessage=async ({data})=>{
  try {
    engine ??= load();
    const py=await engine;
    py.globals.set('request_json',JSON.stringify(data));
    const result=py.runPython('json.dumps(register_camera(json.loads(request_json)), allow_nan=False)');
    self.postMessage({result:JSON.parse(result)});
  } catch(e) {engine=null; self.postMessage({error:e.message});}
};
