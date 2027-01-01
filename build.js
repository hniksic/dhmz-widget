import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const assets = ['index.html', 'style.css', 'sw.js', 'manifest.json',
                'icon.svg', 'icon-192.png', 'icon-512.png'];

mkdirSync('dist', { recursive: true });

const ctx = await esbuild.context({
  entryPoints: ['src/app.js'],
  bundle: true,
  outfile: 'dist/bundle.js',
  format: 'iife',
  minify: !watch,
  write: false,
  plugins: [{
    name: 'widget-build',
    setup(build) {
      // A CSS or HTML edit alone should also trigger a rebuild in watch mode.
      build.onLoad({ filter: /[/\\]app\.js$/ }, ({ path }) => ({
        contents: readFileSync(path),
        watchFiles: assets.map(file => `public/${file}`),
      }));

      // Identify the actual output, including uncommitted changes. Hash the bundle
      // before substituting the ID to keep identical builds reproducible.
      build.onEnd(({ errors, outputFiles }) => {
        if (errors.length) return;
        const [bundle] = outputFiles;
        const hash = createHash('sha256').update(bundle.contents);
        for (const file of assets) {
          const data = readFileSync(`public/${file}`);
          hash.update(data);
          writeFileSync(`dist/${file}`, data);
        }
        const id = hash.digest('hex').slice(0, 8);
        writeFileSync(bundle.path, bundle.text.replace('__BUILD_ID__', id));
        console.log(`Build ${id}: dist/bundle.js`);
      });
    },
  }],
});

if (watch) {
  await ctx.watch();
  console.log('Watching for changes...');
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
