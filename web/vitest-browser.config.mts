import { defineConfig } from 'vitest/config';
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, ARTIFACT_FRAME_PATH } from '../src/browser/artifact-frame.ts';

export default defineConfig({
  plugins: [
    {
      name: 'meshrooms-artifact-frame',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = req.url?.split('?')[0];
          if (url === ARTIFACT_FRAME_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
            res.statusCode = 200;
            for (const [key, value] of Object.entries(ARTIFACT_FRAME_HEADERS)) {
              res.setHeader(key, value);
            }
            res.end(req.method === 'HEAD' ? undefined : ARTIFACT_FRAME_HTML);
            return;
          }
          next();
        });
      },
    },
  ],
});
