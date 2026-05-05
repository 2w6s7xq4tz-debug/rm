import express from 'express';
import cors from 'cors';
import http from 'http';
import https from 'https';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const LOG_FILE = '/tmp/proxy_log.txt';
const logLine = (msg) => {
  try {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    fs.appendFileSync(LOG_FILE, line);
    console.log(msg);
  } catch (e) {}
};

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cors());

const DATA_FILE = join(__dirname, 'data.json');

// Initialize data.json if it doesn't exist
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify({
    catalog: [],
    stats: {},
    users: [{ username: 'admin', password: 'admin', role: 'super', createdAt: Date.now() }]
  }, null, 2));
}

// Data API
app.get('/api/data', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Failed to read data' });
  }
});

app.post('/api/data', (req, res) => {
  try {
    const data = req.body;
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save data' });
  }
});

// The proxy endpoint
app.use((req, res, next) => {
  if (req.url !== '/health') {
    console.log(`${req.method} ${req.url}`);
  }
  next();
});

// The proxy endpoint
app.get('/panel(.html)?', (req, res) => {
  res.sendFile(join(__dirname, 'dist', 'panel.html'));
});

app.get('/proxy', (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || targetUrl.trim() === '') {
    return res.status(400).send('Missing or empty url param');
  }

  try {
    const fetchWithRedirects = (url, depth = 0) => {
      if (depth > 5) {
        console.error(`Max redirects reached for ${url}`);
        return res.status(502).send('Too many redirects');
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(url);
      } catch (e) {
        // Try decoding if it was double encoded
        try {
          parsedUrl = new URL(decodeURIComponent(url));
        } catch (e2) {
          console.error(`Invalid URL in proxy: ${url}`);
          return res.status(400).send('Invalid url');
        }
      }

      const clientHeaders = {};
      const allowedHeaders = ['range', 'accept', 'user-agent', 'accept-language', 'content-type', 'referer', 'origin'];
      
      Object.keys(req.headers).forEach(key => {
        if (allowedHeaders.includes(key.toLowerCase())) {
          clientHeaders[key] = req.headers[key];
        }
      });
      
      if (!clientHeaders['user-agent']) {
        clientHeaders['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36';
      }

      const options = {
        method: req.method || 'GET',
        headers: clientHeaders,
        timeout: 60000 // 60s timeout for streams
      };

      const httpx = parsedUrl.protocol === 'https:' ? https : http;

      const proxyReq = httpx.request(parsedUrl, options, (proxyRes) => {
        if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
          let nextUrl = proxyRes.headers.location;
          if (!nextUrl.startsWith('http')) {
            nextUrl = new URL(nextUrl, url).href;
          }
          console.log(`Redirecting to: ${nextUrl}`);
          return fetchWithRedirects(nextUrl, depth + 1);
        }

        if (!res.headersSent) {
          res.status(proxyRes.statusCode);
          
          Object.keys(proxyRes.headers).forEach(key => {
            const lowerKey = key.toLowerCase();
            // Skip problematic headers. 
            if ([
              'content-encoding', 
              'transfer-encoding', 
              'access-control-allow-origin', 
              'connection', 
              'set-cookie',
              'strict-transport-security',
              'content-security-policy',
              'content-length'
            ].includes(lowerKey)) return;
            
            try {
              res.setHeader(key, proxyRes.headers[key]);
            } catch (e) {}
          });
          
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range, Authorization');
          res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

          proxyRes.on('error', (err) => {
            console.error(`Proxy stream error: ${err.message}`);
          });

          proxyRes.pipe(res);
        }
      });

      // Crucial: Handle client disconnection
      req.on('close', () => {
        proxyReq.destroy();
      });

      proxyReq.on('error', (e) => {
        logLine(`Proxy request error for ${url}: ${e.message}`);
        if (!res.headersSent) {
          res.status(502).send('Error connecting to target: ' + e.message);
        }
      });

      proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent) res.status(504).send('Proxy timeout');
      });

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        req.pipe(proxyReq);
      } else {
        proxyReq.end();
      }
    };

    logLine(`Proxying: ${targetUrl}`);
    fetchWithRedirects(targetUrl);
  } catch (err) {
    logLine(`Fatal proxy error: ${err.message}\n${err.stack}`);
    if (!res.headersSent) {
      res.status(500).send(`Internal proxy error: ${err.message}`);
    }
  }
});

app.get('/tmdb-trailer', async (req, res) => {
  const { query, year, type } = req.query;
  if (!query) return res.status(400).json({ error: 'Missing query' });

  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) {
    return res.status(500).json({ error: 'TMDB_API_KEY no configurada en el servidor' });
  }

  try {
    const searchType = type === 'Series' || type === 'Anime' ? 'tv' : 'movie';
    let searchUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}&language=es-MX`;
    if (year) {
      if (searchType === 'tv') searchUrl += `&first_air_date_year=${year}`;
      else searchUrl += `&primary_release_year=${year}`;
    }

    const searchRes = await fetch(searchUrl);
    const searchData = await searchRes.json();
    
    if (!searchData.results || searchData.results.length === 0) {
      return res.status(404).json({ error: 'No found' });
    }

    const tmdbId = searchData.results[0].id;
    const videoUrl = `https://api.themoviedb.org/3/${searchType}/${tmdbId}/videos?api_key=${tmdbKey}&language=es-MX`;
    
    const videoRes = await fetch(videoUrl);
    const videoData = await videoRes.json();

    let trailer = videoData.results?.find(v => v.type === 'Trailer' && v.site === 'YouTube');
    if (!trailer) {
      const enVideoUrl = `https://api.themoviedb.org/3/${searchType}/${tmdbId}/videos?api_key=${tmdbKey}&language=en-US`;
      const enVideoRes = await fetch(enVideoUrl);
      const enVideoData = await enVideoRes.json();
      trailer = enVideoData.results?.find(v => v.type === 'Trailer' && v.site === 'YouTube');
    }

    if (trailer) {
      res.json({ youtubeId: trailer.key });
    } else {
      res.status(404).json({ error: 'No trailer found' });
    }
  } catch (error) {
    console.error('TMDB Error:', error);
    res.status(500).json({ error: 'Failed to fetch from TMDB' });
  }
});

app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

// Serve static files from dist, then root as fallback
app.use(express.static(join(__dirname, 'dist')));
app.use(express.static(__dirname));

app.get('*', (req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

const PORT = 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
