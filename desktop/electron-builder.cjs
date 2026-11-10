module.exports = {
  appId: 'local.agis.desktop',
  productName: 'AGIS',
  electronVersion: '45.2.3',
  electronDist: process.env.AGIS_ELECTRON_DIST || undefined,
  directories: {output:'dist-desktop', buildResources:'desktop/resources'},
  extraMetadata: {main:'desktop/main.mjs',description:'AGIS Windows 工作台',author:'AGIS'},
  files: ['package.json','desktop/*.mjs','src/**/*','config/**/*','tools/hermes-main.py'],
  asar: true,
  compression: 'normal',
  asarUnpack: ['tools/**'],
  npmRebuild: false,
  win: {target:[{target:'portable',arch:['x64']}],signAndEditExecutable:false},
  portable: {artifactName:'AGIS-${version}-win-${arch}-portable.exe'},
  publish: null
};
