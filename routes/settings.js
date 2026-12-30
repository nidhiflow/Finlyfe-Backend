import express from 'express';
import { isMonthlyBalanceKey } from '../services/monthlyBalance.js';
import { query } from '../db/index.js';
import { buildBackupData, restoreBackupData, prepareBackup } from '../services/backupData.js';
import { authenticateToken } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticateToken);

router.get('/', async (req, res) => {
  try {
    const result = await query('SELECT * FROM settings WHERE user_id = $1', [req.user.id]);
    // Format to a JSON object of key-values
    const settingsMap = {};
    result.rows.forEach(r => {
      try {
        settingsMap[r.key] = JSON.parse(r.value);
      } catch {
        settingsMap[r.key] = r.value;
      }
    });
    res.json(settingsMap);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const data = req.body;
  if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'Invalid settings'});
  if(Object.keys(data).some(isMonthlyBalanceKey))return res.status(400).json({error:'Use the monthly carry-forward controls'});
  try {
    for (const [key, value] of Object.entries(data)) {
      const valStr = typeof value === 'object' ? JSON.stringify(value) : String(value);
      await query(`
        INSERT INTO settings (user_id, key, value) 
        VALUES ($1, $2, $3)
        ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value
      `, [req.user.id, key, valStr]);
    }
    res.json({ message: "Settings updated successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/backup', async (req, res) => {
  try { res.set('Cache-Control','no-store').json(await buildBackupData(req.userId)); }
  catch(err) { console.error('Backup failed:',err.message); res.status(500).json({error:'Could not create backup'}); }
});
router.post('/restore/preview',async(req,res)=>{
  try{const {summary,warnings}=prepareBackup(req.body.backup||req.body,req.userId,req.body.legacyMode);res.json({summary,warnings});}
  catch(err){res.status(400).json({error:err.message});}
});
router.post('/restore', async (req, res) => {
  let data;
  try { data=prepareBackup(req.body.backup||req.body,req.userId,req.body.legacyMode).data; }
  catch(err) { return res.status(400).json({error:err.message}); }
  try { await restoreBackupData(data, req.userId); res.json({message:'Data restored successfully'}); }
  catch(err) { if(err.code==='PREMIUM_REQUIRED')return res.status(403).json({code:err.code,error:err.message});console.error('Restore failed:',err.message); res.status(500).json({error:'Restore failed. Existing data was not changed.'}); }
});
export default router;
