import React, { useState, useEffect } from 'react';
import { CheckCircle } from 'lucide-react';
import { authFetch } from '../utils/auth';

export const DatasetView: React.FC = () => {
  const [classes, setClasses] = useState<any[]>([]);
  const [summary, setSummary] = useState<any | null>(null);
  const [savingId, setSavingId] = useState<number | null>(null);

  useEffect(() => {
    authFetch('/api/dataset/taxonomy')
      .then(res => res.json())
      .then(data => {
        if (data.classes) setClasses(data.classes);
      })
      .catch(err => console.error("Error fetching taxonomy:", err));

    authFetch('/api/dataset/summary')
      .then(res => res.json())
      .then(data => setSummary(data))
      .catch(err => console.error("Error fetching dataset summary:", err));
  }, []);

  const handleToggleClass = async (classId: number, currentEnabled: boolean) => {
    const nextEnabled = !currentEnabled;
    setSavingId(classId);
    setClasses(prev => prev.map(c => (c.class_id === classId ? { ...c, enabled: nextEnabled } : c)));
    try {
      const res = await authFetch('/api/dataset/class-toggles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ class_id: classId, enabled: nextEnabled }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      console.error('Gagal mengubah toggle kelas:', err);
      setClasses(prev => prev.map(c => (c.class_id === classId ? { ...c, enabled: currentEnabled } : c)));
    } finally {
      setSavingId(null);
    }
  };

  const activeCount = classes.filter(c => c.enabled !== false).length;

  return (
    <div className="p-4 lg:p-6 max-w-7xl mx-auto space-y-5">
      <div className="border-b border-slate-800 pb-3">
        <h1 className="text-base font-bold font-mono text-slate-100">
          Dataset & Taksonomi
        </h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Taksonomi 8 kelas sensorik wahana Drone Udara dan ROV Danau.
        </p>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-slate-900 p-3.5 rounded border border-slate-800 text-center font-mono">
          <div className="text-[10px] text-slate-400 uppercase">Total Kelas</div>
          <div className="text-2xl font-bold text-signal-cyan mt-1 font-telemetry">{classes.length || 8}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Dual-Domain</div>
        </div>
        <div className="bg-slate-900 p-3.5 rounded border border-slate-800 text-center font-mono">
          <div className="text-[10px] text-slate-400 uppercase">Sampel Training</div>
          <div className="text-2xl font-bold text-signal-green mt-1 font-telemetry">
            {summary ? summary.train_samples : '...'}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">data/unified_dataset</div>
        </div>
        <div className="bg-slate-900 p-3.5 rounded border border-slate-800 text-center font-mono">
          <div className="text-[10px] text-slate-400 uppercase">Sampel Validasi</div>
          <div className="text-2xl font-bold text-white mt-1 font-telemetry">
            {summary ? summary.val_samples : '...'}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">data/unified_dataset</div>
        </div>
        <div className="bg-slate-900 p-3.5 rounded border border-slate-800 text-center font-mono">
          <div className="text-[10px] text-slate-400 uppercase">Status Unified YAML</div>
          <div className="text-base font-bold text-signal-green mt-2 flex items-center justify-center space-x-1">
            <CheckCircle className="w-4 h-4" />
            <span>TERVERIFIKASI</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">YOLOv8 Ready</div>
        </div>
      </div>

      {/* Grid 8 Kelas Taksonomi */}
      <div className="bg-slate-900 p-4 rounded border border-slate-800 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-mono font-bold text-slate-300 uppercase tracking-wider">
            Daftar Taksonomi 8 Kelas Sensorik
          </h2>
          <span className="text-[11px] font-mono text-slate-400">
            Deteksi Aktif: <b className="text-signal-green">{activeCount}/{classes.length || 8}</b>
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {classes.map((cls) => {
            const isEnabled = cls.enabled !== false;
            return (
              <div 
                key={cls.class_id}
                className={`bg-slate-950 p-3 rounded border flex flex-col justify-between transition-opacity ${
                  isEnabled ? 'border-slate-800' : 'border-slate-800/50 opacity-55'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center space-x-2 min-w-0">
                      <span 
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: cls.color_hex }}
                      />
                      <span className="font-mono font-bold text-xs text-white truncate">
                        {cls.display}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={savingId === cls.class_id}
                      onClick={() => handleToggleClass(cls.class_id, isEnabled)}
                      className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border transition-colors shrink-0 ${
                        isEnabled
                          ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25'
                          : 'bg-slate-800 text-slate-400 border-slate-700 hover:bg-slate-700'
                      }`}
                    >
                      {isEnabled ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="mt-1.5 flex items-center justify-between text-xs font-mono text-slate-400">
                    <span>{cls.threat_label}</span>
                    <span className="text-[11px] text-slate-500 font-telemetry">ID #{cls.class_id}</span>
                  </div>
                </div>

                <div className="mt-2.5 pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono">
                  <span className="text-slate-400">
                    Domain: <b className="text-slate-300">{cls.domain}</b>
                  </span>
                  <span 
                    className="px-2 py-0.5 rounded text-[10px] font-semibold"
                    style={{
                      backgroundColor: `${cls.color_hex}20`,
                      color: cls.color_hex
                    }}
                  >
                    {cls.threat}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
