/* books-preload.js - lightweight fingerprint hardening for persist:sb-books windows.
   Runs inside contextIsolation/sandbox with zero privileged IPC exposure. */
(function () {
  'use strict';
  var PATCH = '(function(){try{' +
    'try{Object.defineProperty(navigator,"webdriver",{configurable:true,get:function(){return undefined;}});}catch(e){}' +
    'try{if(!window.chrome){Object.defineProperty(window,"chrome",{configurable:true,value:{runtime:{},app:{isInstalled:false},csi:function(){return {};},loadTimes:function(){return {};}}});}}catch(e){}' +
    'try{Object.defineProperty(navigator,"languages",{configurable:true,get:function(){return ["en-US","en"];}});}catch(e){}' +
    'try{if(!navigator.plugins||navigator.plugins.length===0){' +
      'var fakePlugins=[{name:"PDF Viewer",filename:"internal-pdf-viewer",description:"Portable Document Format"},{name:"Chrome PDF Viewer",filename:"internal-pdf-viewer",description:"Portable Document Format"},{name:"Chromium PDF Viewer",filename:"internal-pdf-viewer",description:"Portable Document Format"}];' +
      'Object.defineProperty(navigator,"plugins",{configurable:true,get:function(){return fakePlugins;}});' +
    '}}catch(e){}' +
  '}catch(e){}})();';
  try {
    require('electron').webFrame.executeJavaScript(PATCH);
  } catch (e) {
    try {
      var s = document.createElement('script');
      s.textContent = PATCH;
      (document.documentElement || document.head).appendChild(s);
      if (s.parentNode) s.parentNode.removeChild(s);
    } catch (e2) {}
  }
})();
