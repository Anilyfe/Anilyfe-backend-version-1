# ANILyfe local development

Run both servers from the workspace root:

```powershell
npm run dev
```

- Frontend: `http://localhost:8080`
- Backend: `http://localhost:4000`
- Health: `http://localhost:4000/api/health`

Run one server at a time:

```powershell
npm run dev:backend
npm run dev:frontend
```

Always open the frontend through `http://localhost:8080`. Opening `index.html` through `file://` is unsupported because the app uses hash routes, fetch/CORS, cookies and static scripts; browser and service-worker behavior differs and cookies may not be sent.

When `NODE_ENV=development`, localhost origins on any port are allowed and local IPs bypass attack lockouts and request inspectors. Production CORS remains strict.
