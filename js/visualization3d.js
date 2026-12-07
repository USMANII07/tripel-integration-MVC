let renderer,scene,camera,group,canvas,axes,drag=null,pan=false,last={x:0,y:0},showAxes=true,color='#8b6cff';
let radius=18,target=new THREE.Vector3(),azimuth=-Math.PI/4,polar=1.03,currentConfig=null;
let scannerGroup,scannerObjectRoot,scannerObject=null,scannerResult=null,scannerUnit='cm';
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
function val(s,scope={}){const n=math.evaluate(String(s),scope);if(!Number.isFinite(n))throw Error('Visualization bound is not finite.');return n}
function keysFor(c){return c.coords==='cartesian'?['x','y','z']:c.coords==='cylindrical'?['theta','r','z']:['theta','phi','rho']}
function xyz(c,s){if(c.coords==='cylindrical')return [s.r*Math.cos(s.theta),s.r*Math.sin(s.theta),s.z];if(c.coords==='spherical')return [s.rho*Math.sin(s.phi)*Math.cos(s.theta),s.rho*Math.sin(s.phi)*Math.sin(s.theta),s.rho*Math.cos(s.phi)];return [s.x,s.y,s.z]}
function coordinateRange(c,key,scope){return c.bounds[key].map(text=>val(text,scope))}
function surface(c,kind,side,material){const keys=keysFor(c),outer=keys[0],middle=keys[1],inner=keys[2],nu=56,nv=40,positions=[],indices=[];const outerRange=coordinateRange(c,outer,{});
 for(let j=0;j<=nv;j++)for(let i=0;i<=nu;i++){const s={};let t=i/nu,u=j/nv;
  if(kind==='cap'){s[outer]=outerRange[0]+(outerRange[1]-outerRange[0])*t;const mr=coordinateRange(c,middle,s);s[middle]=mr[0]+(mr[1]-mr[0])*u;const ir=coordinateRange(c,inner,s);s[inner]=side==='upper'?ir[1]:ir[0]}
  else if(kind==='outerWall'){s[outer]=side==='upper'?outerRange[1]:outerRange[0];const mr=coordinateRange(c,middle,s);s[middle]=mr[0]+(mr[1]-mr[0])*t;const ir=coordinateRange(c,inner,s);s[inner]=ir[0]+(ir[1]-ir[0])*u}
  else{s[outer]=outerRange[0]+(outerRange[1]-outerRange[0])*t;const mr=coordinateRange(c,middle,s);s[middle]=side==='upper'?mr[1]:mr[0];const ir=coordinateRange(c,inner,s);s[inner]=ir[0]+(ir[1]-ir[0])*u}
  positions.push(...xyz(c,s));
 }
 for(let j=0;j<nv;j++)for(let i=0;i<nu;i++){const p=j*(nu+1)+i,q=p+nu+1;indices.push(p,q,p+1,p+1,q,q+1)}
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));geometry.setIndex(indices);geometry.computeVertexNormals();const mesh=new THREE.Mesh(geometry,material);mesh.castShadow=true;mesh.receiveShadow=true;group.add(mesh);
 const lines=new THREE.LineSegments(new THREE.EdgesGeometry(geometry,28),new THREE.LineBasicMaterial({color:side==='upper'?0xc3b4ff:0x63d9d1,transparent:true,opacity:.26}));group.add(lines);return positions;
}
function labelSprite(text,size=.33){const c=document.createElement('canvas');c.width=128;c.height=64;const ctx=c.getContext('2d');ctx.font='600 32px sans-serif';ctx.textAlign='center';ctx.fillStyle='#c3cfea';ctx.fillText(text,64,42);const texture=new THREE.CanvasTexture(c);const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,transparent:true,depthTest:false}));sprite.scale.set(size*2,size,1);return sprite}
function grid(extent){const divisions=40,grid=new THREE.GridHelper(extent*2,divisions,0x51638e,0x273451);grid.rotation.x=Math.PI/2;grid.position.z=0;group.add(grid);axes=new THREE.AxesHelper(extent);group.add(axes);const step=extent/5;
 for(const [name,pos] of [['X',[extent*1.08,0,0]],['Y',[0,extent*1.08,0]],['Z',[0,0,extent*1.08]]]){const sprite=labelSprite(name,.42);sprite.position.set(...pos);group.add(sprite)}
 for(let i=-4;i<=4;i++){if(!i)continue;const v=step*i;for(const [text,pos] of [[String(Number(v.toPrecision(2))),[v,-step*.22,0]],[String(Number(v.toPrecision(2))),[step*.22,v,0]],[String(Number(v.toPrecision(2))),[step*.22,0,v]]]){const sprite=labelSprite(text,.18);sprite.position.set(...pos);group.add(sprite)}}axes.visible=showAxes;
}
function orient(view='iso'){const d=radius;if(view==='front'){azimuth=-Math.PI/2;polar=Math.PI/2;camera.up.set(0,0,1)}else if(view==='side'){azimuth=0;polar=Math.PI/2;camera.up.set(0,0,1)}else if(view==='top'){azimuth=-Math.PI/2;polar=.035;camera.up.set(0,1,0)}else{azimuth=-Math.PI/4;polar=1.03;camera.up.set(0,0,1)}const sin=Math.sin(polar);camera.position.set(target.x+d*sin*Math.cos(azimuth),target.y+d*sin*Math.sin(azimuth),target.z+d*Math.cos(polar));camera.lookAt(target);camera.updateProjectionMatrix()}
function fit(positions){if(!positions?.length)return;const box=new THREE.Box3();for(let i=0;i<positions.length;i+=3)box.expandByPoint(new THREE.Vector3(positions[i],positions[i+1],positions[i+2]));const size=box.getSize(new THREE.Vector3());target.copy(box.getCenter(new THREE.Vector3()));const maxDim=Math.max(size.x,size.y,size.z,.8),extent=maxDim*1.45;radius=maxDim*2.35/Math.tan(THREE.MathUtils.degToRad(camera.fov/2));camera.near=Math.max(.01,radius/2000);camera.far=radius*8;grid(extent);orient('iso')}
function clearGroup(){for(const obj of [...group.children]){group.remove(obj);obj.geometry?.dispose();if(obj.material){if(Array.isArray(obj.material))obj.material.forEach(m=>{m.map?.dispose();m.dispose()});else{obj.material.map?.dispose();obj.material.dispose()}}}}
function updateRendererSize(){if(!renderer||!canvas)return;const w=Math.max(canvas.clientWidth,1),h=Math.max(canvas.clientHeight,1);renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix()}
function init(){canvas=document.querySelector('#three-canvas');scene=new THREE.Scene();scene.background=new THREE.Color('#080e20');camera=new THREE.PerspectiveCamera(45,1,.05,2000);camera.up.set(0,0,1);renderer=new THREE.WebGLRenderer({antialias:true,alpha:false,powerPreference:'high-performance'});renderer.setPixelRatio(Math.min(devicePixelRatio,2));renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFSoftShadowMap;canvas.appendChild(renderer.domElement);group=new THREE.Group();scannerGroup=new THREE.Group();scene.add(group,scannerGroup);scene.add(new THREE.HemisphereLight(0xdbe5ff,0x182139,1.7));const light=new THREE.DirectionalLight(0xffffff,2.5);light.position.set(8,-5,16);light.castShadow=true;light.shadow.mapSize.set(1024,1024);scene.add(light);const fill=new THREE.PointLight(0x638cff,1.4);fill.position.set(-7,8,5);scene.add(fill);grid(12);orient();new ResizeObserver(updateRendererSize).observe(canvas);updateRendererSize();const animate=()=>{requestAnimationFrame(animate);renderer.render(scene,camera)};animate();
 renderer.domElement.addEventListener('pointerdown',e=>{drag=e.pointerId;last={x:e.clientX,y:e.clientY};pan=e.button===2||e.shiftKey;renderer.domElement.setPointerCapture(e.pointerId)});
 renderer.domElement.addEventListener('pointermove',e=>{if(drag===null)return;const dx=e.clientX-last.x,dy=e.clientY-last.y;last={x:e.clientX,y:e.clientY};if(pan){const scale=radius/Math.max(canvas.clientHeight,1);const right=new THREE.Vector3(-Math.sin(azimuth),Math.cos(azimuth),0),up=new THREE.Vector3(-Math.cos(azimuth)*Math.cos(polar),-Math.sin(azimuth)*Math.cos(polar),Math.sin(polar));target.addScaledVector(right,-dx*scale).addScaledVector(up,dy*scale);orientFromState()}else{azimuth-=dx*.006;polar=clamp(polar+dy*.006,.035,Math.PI-.035);orientFromState()}});
 renderer.domElement.addEventListener('pointerup',()=>drag=null);renderer.domElement.addEventListener('pointercancel',()=>drag=null);renderer.domElement.addEventListener('contextmenu',e=>e.preventDefault());renderer.domElement.addEventListener('wheel',e=>{e.preventDefault();radius=clamp(radius*Math.exp(e.deltaY*.001),.4,1e5);orientFromState()},{passive:false});document.addEventListener('fullscreenchange',updateRendererSize);
}
function orientFromState(){const sin=Math.sin(polar);camera.up.set(0,Math.abs(sin)<.08?1:0,Math.abs(sin)<.08?0:1);camera.position.set(target.x+radius*sin*Math.cos(azimuth),target.y+radius*sin*Math.sin(azimuth),target.z+radius*Math.cos(polar));camera.lookAt(target);camera.updateProjectionMatrix()}

function clearScannerGroup(){
 if(!scannerGroup)return;
 for(const obj of [...scannerGroup.children]){
  scannerGroup.remove(obj);
  obj.traverse?.(child=>{
   child.geometry?.dispose();
   if(Array.isArray(child.material))child.material.forEach(m=>{m.map?.dispose();m.dispose()});
   else if(child.material){child.material.map?.dispose();child.material.dispose()}
  });
 }
 scannerObjectRoot=null;scannerObject=null;
}
function scannerFit(){
 if(!scannerObject)return;
 scannerObject.updateMatrixWorld(true);
 const box=new THREE.Box3().setFromObject(scannerObject);
 if(box.isEmpty())return;
 const size=box.getSize(new THREE.Vector3());
 target.set(0,0,0);
 const maxDim=Math.max(size.x,size.y,size.z,.01);
 const floor=box.min.z;
 const grid=new THREE.GridHelper(maxDim*2.4,24,0x51638e,0x273451);
 grid.rotation.x=Math.PI/2;grid.position.z=floor-maxDim*.04;scannerGroup.add(grid);
 const axesHelper=new THREE.AxesHelper(maxDim*.7);axesHelper.position.set(box.min.x,box.min.y,floor-maxDim*.04);scannerGroup.add(axesHelper);
 for(const [name,position] of [["X",[box.min.x+maxDim*.78,box.min.y,floor-maxDim*.04]],["Y",[box.min.x,box.min.y+maxDim*.78,floor-maxDim*.04]],["Z",[box.min.x,box.min.y,floor+maxDim*.78]]]){const axisLabel=labelSprite(name,.2);axisLabel.position.set(...position);scannerGroup.add(axisLabel)}
 if(scannerResult?.calibration?.calibrated || scannerResult?.estimated){
  const markGroup=new THREE.Group(),material=new THREE.LineBasicMaterial({color:0x72e2d0});
  const addLine=(points)=>{const geo=new THREE.BufferGeometry().setFromPoints(points.map(p=>new THREE.Vector3(...p)));markGroup.add(new THREE.Line(geo,material))};
  const pad=maxDim*.09,low=box.min,high=box.max;
  const addArrow=(tip,axis,direction)=>{for(const side of [-1,1]){const base=[...tip];base[axis]-=direction*pad*.5;const wing=[...base];wing[(axis+1)%3]+=side*pad*.22;addLine([tip,wing])}};
  const x1=low.x,x2=high.x,y=low.y-pad,z=low.z-pad;
  addLine([[x1,y,z],[x2,y,z]]);addArrow([x1,y,z],0,1);addArrow([x2,y,z],0,-1);
  const y1=low.y,y2=high.y,x=low.x-pad,z2=low.z-pad;
  addLine([[x,y1,z2],[x,y2,z2]]);addArrow([x,y1,z2],1,1);addArrow([x,y2,z2],1,-1);
  const zz1=low.z,zz2=high.z,xx=high.x+pad,yy=low.y-pad;
  addLine([[xx,yy,zz1],[xx,yy,zz2]]);addArrow([xx,yy,zz1],2,1);addArrow([xx,yy,zz2],2,-1);
  const factor=scannerUnit==='mm'?1000:scannerUnit==='cm'?100:1,suffix=scannerUnit==='ru'?'model units':scannerUnit;
  const dims=scannerResult.dimensions_m;
  if(dims){
   const labels=[[`${(dims.length*factor).toPrecision(4)} ${suffix}`,[ (x1+x2)/2,y-pad*1.2,z]],[`${(dims.width*factor).toPrecision(4)} ${suffix}`,[x-pad*1.2,(y1+y2)/2,z2]],[`${(dims.height*factor).toPrecision(4)} ${suffix}`,[xx+pad*.8,yy,(zz1+zz2)/2]]];
   for(const [text,pos] of labels){const sprite=labelSprite(text,.3);sprite.material.color.setHex(0x78e6d0);sprite.position.set(...pos);markGroup.add(sprite)}
  }
  scannerGroup.add(markGroup);
 }
 const distance=maxDim*2.5/Math.tan(THREE.MathUtils.degToRad(camera.fov/2));radius=distance;camera.near=Math.max(.001,distance/2000);camera.far=distance*12;azimuth=-Math.PI/4;polar=1.03;orientFromState();
}
export function applyModelScaleCalibration(object,axis,knownDimensionMeters){
 const axisIndex={x:0,y:1,z:2}[axis];
 if(axisIndex===undefined||!Number.isFinite(knownDimensionMeters)||knownDimensionMeters<=0)throw new Error('The scale reference is invalid.');
 object.updateMatrixWorld(true);
 const bounds=new THREE.Box3().setFromObject(object),extent=bounds.getSize(new THREE.Vector3());
 const modelExtent=[extent.x,extent.y,extent.z][axisIndex];
 if(modelExtent<=0)throw new Error('The selected model axis has no measurable size.');
 const factor=knownDimensionMeters/modelExtent;
 object.scale.multiplyScalar(factor);
 object.updateMatrixWorld(true);
 return factor;
}

export function measureLoadedModel(object){
 object.updateMatrixWorld(true);
 const bounds=new THREE.Box3().setFromObject(object);
 if(bounds.isEmpty())throw new Error('The generated GLB has no measurable mesh geometry.');
 const extent=bounds.getSize(new THREE.Vector3());
 const edgeCounts=new Map();let signedVolume=0,triangleCount=0;
 const keyFor=(point)=>[point.x,point.y,point.z].map(value=>Math.round(value*1e5)).join(',');
 const addEdge=(first,second)=>{const a=keyFor(first),b=keyFor(second),key=a<b?`${a}|${b}`:`${b}|${a}`;edgeCounts.set(key,(edgeCounts.get(key)||0)+1)};
 object.traverse(child=>{
  if(!child.isMesh||!child.geometry?.attributes?.position)return;
  const geometry=child.geometry,positions=geometry.attributes.position,index=geometry.index;
  const vertexAt=(vertexIndex)=>new THREE.Vector3().fromBufferAttribute(positions,vertexIndex).applyMatrix4(child.matrixWorld);
  const indexCount=index?index.count:positions.count;
  for(let offset=0;offset+2<indexCount;offset+=3){
   const first=vertexAt(index?index.getX(offset):offset),second=vertexAt(index?index.getX(offset+1):offset+1),third=vertexAt(index?index.getX(offset+2):offset+2);
   signedVolume+=first.dot(second.clone().cross(third))/6;
   addEdge(first,second);addEdge(second,third);addEdge(third,first);triangleCount+=1;
  }
 });
 if(!triangleCount)throw new Error('The generated GLB contains no triangle mesh.');
 const watertight=edgeCounts.size>0&&[...edgeCounts.values()].every(count=>count===2);
 return {
  dimensions_m:{length:extent.x,width:extent.y,height:extent.z},
  volume_m3:watertight?Math.abs(signedVolume):null,
  watertight,
  triangle_count:triangleCount,
 };
}

export function showScannerModel(object,result,unit='cm'){
 clearScannerGroup();scannerResult=result;scannerUnit=unit;scannerObjectRoot=new THREE.Group();scannerObject=object;scannerObjectRoot.add(object);scannerGroup.add(scannerObjectRoot);
 group.visible=false;object.updateMatrixWorld(true);const bounds=new THREE.Box3().setFromObject(object);if(!bounds.isEmpty())scannerObjectRoot.position.sub(bounds.getCenter(new THREE.Vector3()));
 object.traverse(child=>{if(child.isMesh){child.castShadow=true;child.receiveShadow=true}});scannerFit();
}
export function updateScannerUnit(unit){scannerUnit=unit;scannerFit()}
export function clearScannerModel(){clearScannerGroup();scannerResult=null;group.visible=true;if(currentConfig)draw3d(currentConfig);else orient('iso')}
export function setScannerWireframe(enabled){if(!scannerObject)return;scannerObject.traverse(child=>{if(child.isMesh){const materials=Array.isArray(child.material)?child.material:[child.material];materials.forEach(material=>{material.wireframe=enabled;material.needsUpdate=true})}})}

export function draw3d(c){if(!renderer)init();currentConfig=c;clearGroup();const colorTop=new THREE.MeshStandardMaterial({color,transparent:true,opacity:.58,side:THREE.DoubleSide,roughness:.24,metalness:.1,depthWrite:false});const colorSide=new THREE.MeshStandardMaterial({color,transparent:true,opacity:.22,side:THREE.DoubleSide,roughness:.35,metalness:.06,depthWrite:false});const bottom=new THREE.MeshStandardMaterial({color:0x4fd2c7,transparent:true,opacity:.26,side:THREE.DoubleSide,depthWrite:false});const points=[];try{points.push(...surface(c,'cap','upper',colorTop),...surface(c,'cap','lower',bottom));const keys=keysFor(c),outer=keys[0],middle=keys[1],outerLim=coordinateRange(c,outer,{}),midProbe={};midProbe[outer]=(outerLim[0]+outerLim[1])/2;const midLim=coordinateRange(c,middle,midProbe);if(!(c.coords!=='cartesian'&&Math.abs(Math.abs(outerLim[1]-outerLim[0])-Math.PI*2)<1e-5)){points.push(...surface(c,'outerWall','lower',colorSide),...surface(c,'outerWall','upper',colorSide))}for(const side of ['lower','upper']){if(c.coords==='cylindrical'&&side==='lower'&&Math.abs(midLim[0])<1e-8)continue;if(c.coords==='spherical'&&Math.abs((midLim[side==='upper'?1:0])-(side==='upper'?Math.PI:0))<1e-8)continue;points.push(...surface(c,'middleWall',side,colorSide))}fit(points);if(scannerObject){group.visible=false;scannerFit()}}catch(e){console.warn('3D region could not be fully sampled:',e.message);grid(12)}axes.visible=showAxes;}
function setPresentation(active){document.body.classList.toggle('presentation-mode',active);document.querySelector('#presentation').textContent=active?'Exit presentation':'Presentation mode';requestAnimationFrame(updateRendererSize)}
export function init3d(){init();document.querySelector('#color').addEventListener('input',e=>{color=e.target.value;if(currentConfig)draw3d(currentConfig)});document.querySelector('#toggle-axes').addEventListener('click',e=>{showAxes=!showAxes;if(axes)axes.visible=showAxes;e.currentTarget.textContent=showAxes?'Hide axes':'Show axes'});document.querySelector('#reset-camera').addEventListener('click',()=>{if(currentConfig)draw3d(currentConfig);else orient('iso')});document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>orient(button.dataset.view)));document.querySelector('#fullscreen').addEventListener('click',async()=>{const stage=document.querySelector('#stage-shell');if(!document.fullscreenElement)await stage.requestFullscreen?.();else await document.exitFullscreen?.()});document.querySelector('#presentation').addEventListener('click',()=>setPresentation(!document.body.classList.contains('presentation-mode')));document.querySelector('#presentation-exit').addEventListener('click',()=>setPresentation(false));document.addEventListener('keydown',e=>{if(e.key==='Escape'&&document.body.classList.contains('presentation-mode'))setPresentation(false)})}
export function updatePresentationInfo({config,result}){if(!config||!result)return;document.querySelector('#present-shape').textContent=config.shape;document.querySelector('#present-volume').textContent=`${result.value.toFixed(4)} ${config.units}³`}
