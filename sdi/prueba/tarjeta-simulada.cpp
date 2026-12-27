// Tarjeta DeckLink simulada, para probar `sdi` y el puente sin tener ninguna. Está hecha con las cabeceras OFICIALES de Blackmagic a
// propósito: si `decklink.h` no cuadrase con ellas, esto fallaría. No va en ningún instalador.
//
//   git clone --depth 1 https://github.com/obsproject/obs-studio && SDK=obs-studio/plugins/decklink/linux/decklink-sdk
//   g++ -std=c++17 -O2 -shared -fPIC -w -I$SDK tarjeta-simulada.cpp -o libDeckLinkAPI.so
//   LD_LIBRARY_PATH=$PWD FAKE_SIGNAL=1080i50 SDI_PATH=…/sdi node bridge/server.mjs
//
// Entrada: cada segundo, una décima de blanco con un pitido (para medir si imagen y sonido van a la vez). FAKE_SIGNAL (PAL, 1080p25, 1080i50,
// 1080p50, 1080p59.94, 720p50, 2160p25), FAKE_LIFE (segundos), FAKE_OLD=1 (no reconoce sola el formato), FAKE_RGB=1, FAKE_NOSIGNAL=1.
// Salida: deja lo que «sale» en FAKE_OUT (.gray, una miniatura de 160×90 por imagen; .pcm, el sonido; .bad, errores de compás). FAKE_CLOCK
// adelanta o atrasa el reloj de la tarjeta.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#ifdef _WIN32
#include <initguid.h>
#include "DeckLinkAPI.h"
typedef BSTR Name; typedef BOOL Bool; typedef unsigned int U32; typedef LONGLONG I64; typedef unsigned char U8;
static Name mk(const char*t){wchar_t w[99];mbstowcs(w,t,99);return SysAllocString(w);}
#define CC STDMETHODCALLTYPE
#else
#include "DeckLinkAPI.h"
typedef const char* Name; typedef bool Bool; typedef uint32_t U32; typedef int64_t I64; typedef uint8_t U8;
static Name mk(const char*t){return strdup(t);}
#define CC
static bool operator==(const REFIID&a,const REFIID&b){return !memcmp(&a,&b,16);}
#endif
using namespace std::chrono;
static const char* env(const char*k,const char*d){const char*v=getenv(k);return v?v:d;}
template<class T> struct Ref:T{std::atomic<int> n{1};virtual ~Ref(){} 
 HRESULT CC QueryInterface(REFIID,void**o)override{*o=nullptr;return E_NOINTERFACE;}
 ULONG CC AddRef()override{return ++n;} ULONG CC Release()override{int r=--n;if(!r)delete this;return r;}};
struct M{U32 id;const char*name;long w,h;I64 d,s;U32 f;};
static const M MODES[]={{bmdModePAL,"PAL",720,576,1000,25000,bmdUpperFieldFirst},{bmdModeHD1080p25,"1080p25",1920,1080,1000,25000,bmdProgressiveFrame},{bmdModeHD1080i50,"1080i50",1920,1080,1000,25000,bmdUpperFieldFirst},{bmdModeHD1080p2997,"1080p29.97",1920,1080,1001,30000,bmdProgressiveFrame},{bmdModeHD1080p50,"1080p50",1920,1080,1000,50000,bmdProgressiveFrame},{bmdModeHD1080p5994,"1080p59.94",1920,1080,1001,60000,bmdProgressiveFrame},{bmdModeHD720p50,"720p50",1280,720,1000,50000,bmdProgressiveFrame},{bmdMode4K2160p25,"2160p25",3840,2160,1000,25000,bmdProgressiveFrame}};
static const M* mode(U32 id){for(auto&m:MODES)if(m.id==id)return &m;return nullptr;}
static const M* named(const char*n){for(auto&m:MODES)if(!strcmp(m.name,n))return &m;return &MODES[4];}
struct Mode:Ref<IDeckLinkDisplayMode>{const M*m;Mode(const M*x):m(x){}
 HRESULT CC GetName(Name*o)override{*o=mk(m->name);return S_OK;}
 BMDDisplayMode CC GetDisplayMode()override{return (BMDDisplayMode)m->id;} long CC GetWidth()override{return m->w;} long CC GetHeight()override{return m->h;}
 HRESULT CC GetFrameRate(BMDTimeValue*d,BMDTimeScale*s)override{*d=m->d;*s=m->s;return S_OK;}
 BMDFieldDominance CC GetFieldDominance()override{return (BMDFieldDominance)m->f;} BMDDisplayModeFlags CC GetFlags()override{return (BMDDisplayModeFlags)0;}};
struct Modes:Ref<IDeckLinkDisplayModeIterator>{size_t i=0;HRESULT CC Next(IDeckLinkDisplayMode**o)override{if(i>=sizeof MODES/sizeof*MODES){*o=nullptr;return S_FALSE;}*o=new Mode(&MODES[i++]);return S_OK;}};
template<class T> struct FrameT:Ref<T>{long w,h;U32 pf,fl=0;std::vector<U8> px;FrameT(long a,long b,U32 p,long row):w(a),h(b),pf(p),px(row*b){}
 long CC GetWidth()override{return w;} long CC GetHeight()override{return h;} long CC GetRowBytes()override{return px.size()/h;}
 BMDPixelFormat CC GetPixelFormat()override{return (BMDPixelFormat)pf;} BMDFrameFlags CC GetFlags()override{return (BMDFrameFlags)fl;}
 HRESULT CC GetBytes(void**o)override{*o=px.data();return S_OK;}
 HRESULT CC GetTimecode(BMDTimecodeFormat,IDeckLinkTimecode**)override{return S_FALSE;} HRESULT CC GetAncillaryData(IDeckLinkVideoFrameAncillary**)override{return S_FALSE;}};
struct InFrame:FrameT<IDeckLinkVideoInputFrame>{I64 t,d,s;using FrameT::FrameT;
 HRESULT CC GetStreamTime(BMDTimeValue*a,BMDTimeValue*b,BMDTimeScale sc)override{*a=t*d*sc/s;*b=d*sc/s;return S_OK;}
 HRESULT CC GetHardwareReferenceTimestamp(BMDTimeScale,BMDTimeValue*,BMDTimeValue*)override{return E_NOTIMPL;}};
struct Mut:FrameT<IDeckLinkMutableVideoFrame>{using FrameT::FrameT;
 HRESULT CC SetFlags(BMDFrameFlags)override{return S_OK;} HRESULT CC SetTimecode(BMDTimecodeFormat,IDeckLinkTimecode*)override{return S_OK;}
 HRESULT CC SetTimecodeFromComponents(BMDTimecodeFormat,U8,U8,U8,U8,BMDTimecodeFlags)override{return S_OK;}
 HRESULT CC SetAncillaryData(IDeckLinkVideoFrameAncillary*)override{return S_OK;} HRESULT CC SetTimecodeUserBits(BMDTimecodeFormat,BMDTimecodeUserBits)override{return S_OK;}};
struct Aud:Ref<IDeckLinkAudioInputPacket>{std::vector<short> s;long CC GetSampleFrameCount()override{return s.size()/2;} HRESULT CC GetBytes(void**o)override{*o=s.data();return S_OK;} HRESULT CC GetPacketTime(BMDTimeValue*,BMDTimeScale)override{return S_OK;}};
struct In:Ref<IDeckLinkInput>{IDeckLinkInputCallback*cb=nullptr;const M*cur=nullptr;U32 pf=0,fl=0;std::atomic<bool> run{false},paused{false};std::thread th;I64 n=0;
 HRESULT CC DoesSupportVideoMode(BMDVideoConnection,BMDDisplayMode,BMDPixelFormat,BMDVideoInputConversionMode,BMDSupportedVideoModeFlags,BMDDisplayMode*,Bool*s)override{*s=true;return S_OK;}
 HRESULT CC GetDisplayMode(BMDDisplayMode m,IDeckLinkDisplayMode**o)override{auto x=mode(m);*o=x?new Mode(x):nullptr;return x?S_OK:E_FAIL;}
 HRESULT CC GetDisplayModeIterator(IDeckLinkDisplayModeIterator**o)override{*o=new Modes;return S_OK;}
 HRESULT CC SetScreenPreviewCallback(IDeckLinkScreenPreviewCallback*)override{return S_OK;}
 HRESULT CC EnableVideoInput(BMDDisplayMode m,BMDPixelFormat p,BMDVideoInputFlags f)override{cur=mode(m);pf=p;fl=f;return cur?S_OK:E_FAIL;}
 HRESULT CC DisableVideoInput()override{return S_OK;} HRESULT CC GetAvailableVideoFrameCount(U32*)override{return S_OK;} HRESULT CC SetVideoInputFrameMemoryAllocator(IDeckLinkMemoryAllocator*)override{return S_OK;}
 HRESULT CC EnableAudioInput(BMDAudioSampleRate,BMDAudioSampleType t,U32 c)override{return t==16&&c==2?S_OK:E_FAIL;} HRESULT CC DisableAudioInput()override{return S_OK;} HRESULT CC GetAvailableAudioSampleFrameCount(U32*)override{return S_OK;}
 HRESULT CC StartStreams()override{paused=false;if(run)return S_OK;run=true;if(th.joinable())th.detach();th=std::thread([this]{loop();});return S_OK;}
 HRESULT CC StopStreams()override{run=false;if(th.joinable())th.join();return S_OK;} HRESULT CC PauseStreams()override{paused=true;return S_OK;} HRESULT CC FlushStreams()override{n=0;return S_OK;}
 HRESULT CC SetCallback(IDeckLinkInputCallback*c)override{cb=c;return S_OK;} HRESULT CC GetHardwareReferenceClock(BMDTimeScale,BMDTimeValue*,BMDTimeValue*,BMDTimeValue*)override{return E_NOTIMPL;}
 void loop(){const M*sig=named(env("FAKE_SIGNAL","1080p50"));bool rgb=atoi(env("FAKE_RGB","0"));U32 sf=rgb?bmdFormat8BitBGRA:bmdFormat8BitYUV;int life=atoi(env("FAKE_LIFE","0"));int pad=atoi(env("FAKE_PAD","0"));
  auto t0=steady_clock::now();I64 k=0;I64 smp=0;
  std::vector<InFrame*> pic;
  while(run){k++;std::this_thread::sleep_until(t0+microseconds(k*1000000*sig->d/sig->s));if(paused)continue;
   bool match=cur==sig&&pf==sf;
   if(!match){ if((fl&bmdVideoInputEnableFormatDetection)&&k==5){Mode m(sig);cb->VideoInputFormatChanged(bmdVideoInputDisplayModeChanged,&m,rgb?bmdDetectedVideoInputRGB444:bmdDetectedVideoInputYCbCr422);continue;}
    InFrame*f=new InFrame(cur->w,cur->h,pf,cur->w*2);f->fl=bmdFrameHasNoInputSource;f->t=k;f->d=1;f->s=25;cb->VideoInputFrameArrived(f,nullptr);f->Release();continue;}
   if(atoi(env("FAKE_NOSIGNAL","0"))||(life&&n>life*sig->s/sig->d)){InFrame*f=new InFrame(cur->w,cur->h,pf,cur->w*2);f->fl=bmdFrameHasNoInputSource;cb->VideoInputFrameArrived(f,nullptr);f->Release();continue;}
   // cada segundo, 100 ms de blanco con pitido; barra que se mueve
   InFrame*f=new InFrame(sig->w,sig->h,sf,sig->w*(rgb?4:2)+pad);f->t=n;f->d=sig->d;f->s=sig->s;double sec=(double)n*sig->d/sig->s;bool on=sec-(I64)sec<0.0999;long row=f->GetRowBytes();
   std::vector<U8> line(row);for(long x=0;x<sig->w;x++){bool bar=(x/8)%40==(n%40);U8 y=on?235:bar?180:40;if(rgb){line[x*4]=y;line[x*4+1]=on?y:y/2;line[x*4+2]=on?y:0;line[x*4+3]=255;}else{line[x*2]=on?128:x&1?200:90;line[x*2+1]=y;}}
   for(long y=0;y<sig->h;y++)memcpy(&f->px[y*row],line.data(),row);
   Aud a;I64 to=(n+1)*48000*sig->d/sig->s;for(;smp<to;smp++){short v=smp%48000<4800?(smp/24%2?9000:-9000):0;a.s.push_back(v);a.s.push_back(v);}
   cb->VideoInputFrameArrived(f,&a);f->Release();n++;}
 }};
struct Out:Ref<IDeckLinkOutput>{IDeckLinkVideoOutputCallback*cb=nullptr;const M*cur=nullptr;struct Q{IDeckLinkVideoFrame*f;I64 t;};std::deque<Q> q;std::mutex mx;std::vector<short> au;I64 nextA=0,nextT=0;int bad=0;std::atomic<bool> run{false};FILE*fv=nullptr,*fa=nullptr;
 HRESULT CC DoesSupportVideoMode(BMDVideoConnection,BMDDisplayMode m,BMDPixelFormat,BMDVideoOutputConversionMode,BMDSupportedVideoModeFlags,BMDDisplayMode*,Bool*s)override{*s=m!=bmdModePAL;return S_OK;}
 HRESULT CC GetDisplayMode(BMDDisplayMode m,IDeckLinkDisplayMode**o)override{auto x=mode(m);*o=x?new Mode(x):nullptr;return x?S_OK:E_FAIL;}
 HRESULT CC GetDisplayModeIterator(IDeckLinkDisplayModeIterator**o)override{*o=new Modes;return S_OK;}
 HRESULT CC SetScreenPreviewCallback(IDeckLinkScreenPreviewCallback*)override{return S_OK;}
 HRESULT CC EnableVideoOutput(BMDDisplayMode m,BMDVideoOutputFlags)override{cur=mode(m);return S_OK;} HRESULT CC DisableVideoOutput()override{return S_OK;} HRESULT CC SetVideoOutputFrameMemoryAllocator(IDeckLinkMemoryAllocator*)override{return S_OK;}
 HRESULT CC CreateVideoFrame(int w,int h,int r,BMDPixelFormat p,BMDFrameFlags,IDeckLinkMutableVideoFrame**o)override{*o=new Mut(w,h,p,r);return S_OK;}
 HRESULT CC CreateAncillaryData(BMDPixelFormat,IDeckLinkVideoFrameAncillary**)override{return E_NOTIMPL;} HRESULT CC DisplayVideoFrameSync(IDeckLinkVideoFrame*)override{return S_OK;}
 HRESULT CC ScheduleVideoFrame(IDeckLinkVideoFrame*f,BMDTimeValue t,BMDTimeValue d,BMDTimeScale s)override{std::lock_guard<std::mutex> l(mx);if(t!=nextT||d!=cur->d||s!=cur->s)bad++;nextT=t+d;q.push_back({f,t});return S_OK;}
 HRESULT CC SetScheduledFrameCompletionCallback(IDeckLinkVideoOutputCallback*c)override{cb=c;return S_OK;} HRESULT CC GetBufferedVideoFrameCount(U32*)override{return S_OK;}
 HRESULT CC EnableAudioOutput(BMDAudioSampleRate,BMDAudioSampleType,U32 c,BMDAudioOutputStreamType)override{return c==2?S_OK:E_FAIL;} HRESULT CC DisableAudioOutput()override{return S_OK;} HRESULT CC WriteAudioSamplesSync(void*,U32,U32*)override{return S_OK;} HRESULT CC BeginAudioPreroll()override{return S_OK;} HRESULT CC EndAudioPreroll()override{return S_OK;}
 HRESULT CC ScheduleAudioSamples(void*b,U32 n,BMDTimeValue t,BMDTimeScale s,U32*w)override{std::lock_guard<std::mutex> l(mx);if(t!=nextA||s!=48000)bad++;nextA=t+n;au.insert(au.end(),(short*)b,(short*)b+n*2);*w=n;return S_OK;}
 HRESULT CC GetBufferedAudioSampleFrameCount(U32*)override{return S_OK;} HRESULT CC FlushBufferedAudioSamples()override{return S_OK;} HRESULT CC SetAudioCallback(IDeckLinkAudioOutputCallback*)override{return S_OK;}
 HRESULT CC StartScheduledPlayback(BMDTimeValue,BMDTimeScale,double)override{run=true;std::string d=env("FAKE_OUT","/tmp/fakeout");fv=fopen((d+".gray").c_str(),"wb");fa=fopen((d+".pcm").c_str(),"wb");fprintf(stderr,"fake: sale %s\n",cur->name);
  std::thread([this]{double drift=atof(env("FAKE_CLOCK","1"));auto t0=steady_clock::now();for(I64 k=1;run;k++){std::this_thread::sleep_until(t0+microseconds((I64)(k*1000000*cur->d/cur->s*drift)));Q e;{std::lock_guard<std::mutex> l(mx);if(q.empty()){bad++;continue;}e=q.front();q.pop_front();
    void*p;e.f->GetBytes(&p);std::vector<U8> g;for(long y=4;y<cur->h;y+=cur->h/90)for(long x=4;x<cur->w;x+=cur->w/160)if(g.size()<14400)g.push_back(((U8*)p)[(y*cur->w+x)*2+1]);fwrite(g.data(),1,g.size(),fv);
    size_t c=(k*48000*cur->d/cur->s-(k-1)*48000*cur->d/cur->s)*2;if(au.size()<c){bad++;c=au.size();}fwrite(au.data(),2,c,fa);au.erase(au.begin(),au.begin()+c);fflush(fa);fflush(fv);}
   if(k%50==0){FILE*z=fopen((std::string(env("FAKE_OUT","/tmp/fakeout"))+".bad").c_str(),"w");fprintf(z,"%d %lld",bad,(long long)k);fclose(z);}
   cb->ScheduledFrameCompleted(e.f,bmdOutputFrameCompleted);}}).detach();return S_OK;}
 HRESULT CC StopScheduledPlayback(BMDTimeValue,BMDTimeValue*,BMDTimeScale)override{run=false;return S_OK;} HRESULT CC IsScheduledPlaybackRunning(Bool*)override{return S_OK;} HRESULT CC GetScheduledStreamTime(BMDTimeScale,BMDTimeValue*,double*)override{return S_OK;} HRESULT CC GetReferenceStatus(BMDReferenceStatus*)override{return S_OK;}
 HRESULT CC GetHardwareReferenceClock(BMDTimeScale,BMDTimeValue*,BMDTimeValue*,BMDTimeValue*)override{return S_OK;} HRESULT CC GetFrameCompletionReferenceTimestamp(IDeckLinkVideoFrame*,BMDTimeScale,BMDTimeValue*)override{return S_OK;}};
struct Attr:Ref<IDeckLinkProfileAttributes>{int i;Attr(int x):i(x){}HRESULT CC GetFlag(BMDDeckLinkAttributeID id,Bool*v)override{*v=id==BMDDeckLinkSupportsInputFormatDetection&&!atoi(env("FAKE_OLD","0"));return S_OK;}
 HRESULT CC GetInt(BMDDeckLinkAttributeID id,I64*v)override{if(id!=BMDDeckLinkVideoIOSupport)return E_FAIL;*v=i==0?3:i==1?1:2;return S_OK;} HRESULT CC GetFloat(BMDDeckLinkAttributeID,double*)override{return E_FAIL;} HRESULT CC GetString(BMDDeckLinkAttributeID,Name*)override{return E_FAIL;}};
struct Card:Ref<IDeckLink>{int i;Card(int x):i(x){}HRESULT CC QueryInterface(REFIID id,void**o)override{if(id==IID_IDeckLinkInput)*o=static_cast<IDeckLinkInput*>(new In);else if(id==IID_IDeckLinkOutput)*o=static_cast<IDeckLinkOutput*>(new Out);else if(id==IID_IDeckLinkProfileAttributes)*o=static_cast<IDeckLinkProfileAttributes*>(new Attr(i));else{*o=nullptr;return E_NOINTERFACE;}return S_OK;}
 HRESULT CC GetModelName(Name*o)override{*o=mk("DeckLink Duo 2");return S_OK;} HRESULT CC GetDisplayName(Name*o)override{const char*n[]={"DeckLink Duo (1)","DeckLink Duo (2)","UltraStudio Monitor \"3G\""};*o=mk(n[i]);return S_OK;}};
struct It:Ref<IDeckLinkIterator>{int i=0;
#ifdef _WIN32
 HRESULT CC QueryInterface(REFIID,void**o)override{*o=static_cast<IDeckLinkIterator*>(this);AddRef();return S_OK;}
#endif
 HRESULT CC Next(IDeckLink**o)override{if(i>=3){*o=nullptr;return S_FALSE;}*o=new Card(i++);return S_OK;}};
#ifdef _WIN32
struct Fac:Ref<IClassFactory>{HRESULT CC QueryInterface(REFIID,void**o)override{*o=static_cast<IClassFactory*>(this);AddRef();return S_OK;}HRESULT CC CreateInstance(IUnknown*,REFIID,void**o)override{*o=static_cast<IDeckLinkIterator*>(new It);return S_OK;}HRESULT CC LockServer(BOOL)override{return S_OK;}};
extern "C" __declspec(dllexport) HRESULT STDAPICALLTYPE DllGetClassObject(REFCLSID,REFIID,void**o){*o=static_cast<IClassFactory*>(new Fac);return S_OK;}
#else
extern "C" IDeckLinkIterator* CreateDeckLinkIteratorInstance_0004(){return new It;}
#endif
