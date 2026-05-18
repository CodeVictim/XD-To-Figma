const fs = require('fs');
const path = require('path');

const distDir = path.join(__dirname, 'dist');
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

// Step 1: Move compiled code.js from dist/src/ to dist/
const srcCode = path.join(__dirname, 'dist', 'src', 'code.js');
const destCode = path.join(__dirname, 'dist', 'code.js');

if (fs.existsSync(srcCode)) {
  fs.copyFileSync(srcCode, destCode);
  fs.rmSync(path.join(__dirname, 'dist', 'src'), { recursive: true, force: true });
  console.log('✅ Moved dist/src/code.js → dist/code.js');
} else if (!fs.existsSync(destCode)) {
  // tsc may output directly to dist/ if there is only one file with no subdirectory nesting
  console.error('❌ code.js not found in dist/src/ or dist/');
  process.exit(1);
} else {
  console.log('✅ dist/code.js found (compiled directly)');
}

// Step 2: Copy ui.html template → dist/ui.html
// (No external JS injection needed — the UI uses browser-native DecompressionStream)
const htmlTemplate = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
fs.writeFileSync(path.join(distDir, 'ui.html'), htmlTemplate);
console.log('✅ Copied ui.html → dist/ui.html');

console.log('\n✅ Build complete!');
console.log('📦 Plugin files ready:');
console.log('   dist/code.js');
console.log('   dist/ui.html');
console.log('\n🚀 To install:');
console.log('   1. Open Figma Desktop');
console.log('   2. Plugins → Development → Import plugin from manifest');
console.log('   3. Select manifest.json from this directory');
