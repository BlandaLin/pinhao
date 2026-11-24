using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Reflection;

namespace Pinhao
{
    // Compiled once for the .NET 2.0 profile, then transplanted by Pinhao.UnityDisplay.exe.
    // Everything below is reflection-only: no Unity or TextMeshPro reference is embedded.
    internal static class GeneratedFontFallback
    {
        const int DontUnloadUnusedAsset = 32;
        static readonly string[] FontFileNames = new string[] { "PinHaoChinese.ttf", "PinHaoChinese.otf", "PinhaoChinese.ttf", "PinhaoChinese.otf" };
        static readonly string[] OsFontFileNames = new string[] { "msyh.ttc", "msyh.ttf", "simhei.ttf", "simsun.ttc" };
        static readonly string[] OsFontFamilyNames = new string[] { "Microsoft YaHei", "SimHei", "SimSun" };
        static bool _sceneHookTried;
        static string _source = "none";
        static string _path = "";
        static object _fontAsset;
        static object _font;

        public static void BootstrapBeforeSceneLoad()
        {
            try { Bootstrap("BeforeSceneLoad"); }
            catch (Exception ex) { Log("[PinHao] font fallback before-scene bootstrap failed: " + Describe(ex)); }
        }

        public static void BootstrapAfterSceneLoad()
        {
            try { Bootstrap("AfterSceneLoad"); }
            catch (Exception ex) { Log("[PinHao] font fallback after-scene bootstrap failed: " + Describe(ex)); }
        }

        public static void SceneLoadedArgs(object[] args)
        {
            try
            {
                object asset = EnsureFontAsset();
                if (asset == null) { Log("[PinHao] scene-loaded font fallback unavailable source=none"); return; }
                Prepare(asset);
                int mounted = MountFontAsset(asset);
                int texts = RefreshTexts();
                int legacy = ApplyLegacyFonts(_font);
                Log("[PinHao] scene-loaded font fallback source=" + _source + " path=" + _path + " tmpFontAssets=" + mounted.ToString() + " tmpTexts=" + texts.ToString() + " legacyTexts=" + legacy.ToString());
            }
            catch (Exception ex) { Log("[PinHao] scene-loaded font fallback failed: " + Describe(ex)); }
        }

        static void Bootstrap(string stage)
        {
            try { RegisterSceneHook(); }
            catch (Exception ex) { Log("[PinHao] scene hook registration failed: " + Describe(ex)); }
            object asset = EnsureFontAsset();
            if (asset == null) { Log("[PinHao] font fallback unavailable source=none"); return; }
            Prepare(asset);
            int mounted = 0, texts = 0, legacy = 0;
            try { mounted = MountFontAsset(asset); }
            catch (Exception ex) { Log("[PinHao] font asset mount failed: " + Describe(ex)); }
            try { texts = RefreshTexts(); }
            catch (Exception ex) { Log("[PinHao] TMP text refresh failed: " + Describe(ex)); }
            try { legacy = ApplyLegacyFonts(_font); }
            catch (Exception ex) { Log("[PinHao] legacy font switch failed: " + Describe(ex)); }
            SetHideFlags(asset);
            SetHideFlags(_font);
            Log("[PinHao] font fallback mounted stage=" + stage + " source=" + _source + " path=" + _path + " tmpFontAssets=" + mounted.ToString() + " tmpTexts=" + texts.ToString() + " legacyTexts=" + legacy.ToString());
        }

        static object EnsureFontAsset()
        {
            if (_fontAsset != null) return _fontAsset;
            Type assetType = FindType("TMPro.TMP_FontAsset");
            if (assetType == null) assetType = FindType("UnityEngine.TextCore.Text.FontAsset");
            if (assetType == null) { Log("[PinHao] no TMP or TextCore font asset type is loaded"); return null; }
            string external = FindExternalFontPath();
            if (!String.IsNullOrEmpty(external))
            {
                object asset = CreateFromPath(assetType, external);
                if (asset != null)
                {
                    _fontAsset = asset;
                    _source = "external-ttf";
                    _path = external;
                    Prepare(asset);
                    return asset;
                }
                Log("[PinHao] external font could not create a font asset path=" + external);
            }
            string osPath = FindOsFontPath();
            if (!String.IsNullOrEmpty(osPath))
            {
                object asset = CreateFromPath(assetType, osPath);
                if (asset != null)
                {
                    _fontAsset = asset;
                    _source = "os-fallback";
                    _path = osPath;
                    Prepare(asset);
                    return asset;
                }
                Log("[PinHao] OS font path could not create a font asset path=" + osPath);
            }
            object osFont = CreateDynamicOsFont();
            if (osFont != null)
            {
                object asset = CreateFontAssetFromFont(assetType, osFont);
                if (asset != null)
                {
                    _font = osFont;
                    _fontAsset = asset;
                    _source = "os-fallback";
                    _path = "CreateDynamicFontFromOSFont";
                    Prepare(asset);
                    return asset;
                }
            }
            Log("[PinHao] no external or OS Chinese font could be loaded");
            return null;
        }

        static object CreateFromPath(Type assetType, string path)
        {
            object font = CreateUnityFont(path);
            object asset = CreateFontAssetFromString(assetType, path);
            if (asset == null && font != null) asset = CreateFontAssetFromFont(assetType, font);
            if (asset != null) _font = font;
            return asset;
        }

        static object CreateFontAssetFromString(Type assetType, string path)
        {
            MethodInfo method = FindCreateFontAsset(assetType, 7, typeof(string));
            if (method == null) return null;
            ParameterInfo[] parameters = method.GetParameters();
            if (parameters[0].ParameterType != typeof(string) || parameters[1].ParameterType != typeof(int) ||
                parameters[2].ParameterType != typeof(int) || parameters[3].ParameterType != typeof(int) ||
                !parameters[4].ParameterType.IsEnum || parameters[5].ParameterType != typeof(int) ||
                parameters[6].ParameterType != typeof(int)) return null;
            object renderMode = EnumValue(parameters[4].ParameterType, "SDFAA");
            if (renderMode == null) return null;
            return Invoke(method, null, new object[] { path, 0, 48, 5, renderMode, 1024, 1024 });
        }

        static object CreateFontAssetFromFont(Type assetType, object font)
        {
            if (font == null) return null;
            MethodInfo method = FindCreateFontAsset(assetType, 8, font);
            if (method != null)
            {
                ParameterInfo[] parameters = method.GetParameters();
                if (parameters[0].ParameterType.IsAssignableFrom(font.GetType()) && parameters[1].ParameterType == typeof(int) &&
                    parameters[2].ParameterType == typeof(int) && parameters[3].ParameterType.IsEnum &&
                    parameters[4].ParameterType == typeof(int) && parameters[5].ParameterType == typeof(int) &&
                    parameters[6].ParameterType.IsEnum && parameters[7].ParameterType == typeof(bool))
                {
                    object renderMode = EnumValue(parameters[3].ParameterType, "SDFAA");
                    object population = EnumValue(parameters[6].ParameterType, "Dynamic");
                    if (population == null) population = Enum.ToObject(parameters[6].ParameterType, 1);
                    if (renderMode != null) return Invoke(method, null, new object[] { font, 48, 5, renderMode, 1024, 1024, population, true });
                }
            }
            method = FindCreateFontAsset(assetType, 1, font);
            if (method != null) return Invoke(method, null, new object[] { font });
            return null;
        }

        static MethodInfo FindCreateFontAsset(Type type, int count, Type first)
        {
            if (type == null) return null;
            MethodInfo[] methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static);
            for (int i = 0; i < methods.Length; i++)
            {
                if (methods[i].Name != "CreateFontAsset") continue;
                ParameterInfo[] parameters = methods[i].GetParameters();
                if (parameters.Length != count) continue;
                if (first == null || parameters[0].ParameterType == first) return methods[i];
            }
            return null;
        }

        static MethodInfo FindCreateFontAsset(Type type, int count, object font)
        {
            if (type == null || font == null) return null;
            MethodInfo[] methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static);
            for (int i = 0; i < methods.Length; i++)
            {
                if (methods[i].Name != "CreateFontAsset") continue;
                ParameterInfo[] parameters = methods[i].GetParameters();
                if (parameters.Length != count) continue;
                if (parameters[0].ParameterType.IsAssignableFrom(font.GetType())) return methods[i];
            }
            return null;
        }

        static void Prepare(object asset)
        {
            try
            {
                if (!SetMember(asset, "isMultiAtlasTexturesEnabled", true)) SetMember(asset, "m_IsMultiAtlasTexturesEnabled", true);
                object current = GetMember(asset, "atlasPopulationMode");
                Type modeType = current == null ? MemberType(asset, "atlasPopulationMode") : current.GetType();
                if (modeType != null && modeType.IsEnum)
                {
                    object dynamicMode = EnumValue(modeType, "Dynamic");
                    if (dynamicMode != null && !SetMember(asset, "atlasPopulationMode", dynamicMode)) SetMember(asset, "m_AtlasPopulationMode", dynamicMode);
                }
                object material = GetMember(asset, "material");
                if (material == null) material = GetMember(asset, "m_Material");
                if (material == null)
                {
                    object shader = FindShader();
                    object created = CreateMaterial(shader);
                    if (created != null)
                    {
                        if (!SetMember(asset, "material", created)) SetMember(asset, "m_Material", created);
                        material = created;
                    }
                }
                else
                {
                    object existingShader = GetMember(material, "shader");
                    if (existingShader == null) existingShader = GetMember(material, "m_Shader");
                    if (existingShader == null)
                    {
                        object shader = FindShader();
                        if (shader != null && !SetMember(material, "shader", shader)) SetMember(material, "m_Shader", shader);
                    }
                }
                SetHideFlags(asset);
                SetHideFlags(material);
                object atlas = GetMember(asset, "atlasTexture");
                if (atlas == null) atlas = GetMember(asset, "m_AtlasTexture");
                SetHideFlags(atlas);
                object atlases = GetMember(asset, "atlasTextures");
                if (atlases == null) atlases = GetMember(asset, "m_AtlasTextures");
                Array array = atlases as Array;
                if (array != null)
                {
                    for (int i = 0; i < array.Length; i++) SetHideFlags(array.GetValue(i));
                }
                SetHideFlags(_font);
            }
            catch (Exception ex) { Log("[PinHao] font asset preparation failed: " + Describe(ex)); }
        }

        static object FindShader()
        {
            Type assetType = FindType("TMPro.TMP_FontAsset");
            if (assetType != null)
            {
                Array assets = ResourcesFindAll(assetType);
                for (int i = 0; i < assets.Length; i++)
                {
                    object material = GetMember(assets.GetValue(i), "material");
                    if (material == null) material = GetMember(assets.GetValue(i), "m_Material");
                    object shader = GetMember(material, "shader");
                    if (shader == null) shader = GetMember(material, "m_Shader");
                    if (shader != null) return shader;
                }
            }
            Type shaderType = FindType("UnityEngine.Shader");
            MethodInfo find = FindStaticMethod(shaderType, "Find", 1);
            if (find != null)
            {
                string[] names = new string[] { "TextMeshPro/Distance Field", "TextMeshPro/Mobile/Distance Field" };
                for (int i = 0; i < names.Length; i++)
                {
                    object shader = Invoke(find, null, new object[] { names[i] });
                    if (shader != null) return shader;
                }
            }
            return null;
        }

        static object CreateMaterial(object shader)
        {
            if (shader == null) return null;
            Type materialType = FindType("UnityEngine.Material");
            if (materialType == null) return null;
            try { return Activator.CreateInstance(materialType, new object[] { shader }); }
            catch (Exception ex) { Log("[PinHao] material creation failed: " + Describe(ex)); return null; }
        }

        static int MountFontAsset(object singleton)
        {
            int count = 0;
            Type settingsType = FindType("TMPro.TMP_Settings");
            if (settingsType != null)
            {
                try { if (EnsureSettingsFallback(settingsType, singleton)) count++; }
                catch (Exception ex) { Log("[PinHao] TMP_Settings fallback update failed: " + Describe(ex)); }
            }
            Array assets = ResourcesFindAll(singleton.GetType());
            for (int i = 0; i < assets.Length; i++)
            {
                object asset = assets.GetValue(i);
                if (asset == null || object.ReferenceEquals(asset, singleton)) continue;
                try { if (EnsureAssetFallback(asset, singleton)) count++; }
                catch (Exception ex) { Log("[PinHao] TMP font fallback table update failed: " + Describe(ex)); }
            }
            return count;
        }

        static bool EnsureSettingsFallback(Type settingsType, object singleton)
        {
            object list = GetStaticMember(settingsType, "fallbackFontAssets");
            if (list == null)
            {
                object instance = GetStaticMember(settingsType, "instance");
                if (instance == null) instance = GetStaticMember(settingsType, "s_Instance");
                if (instance != null)
                {
                    list = GetMember(instance, "m_fallbackFontAssets");
                    if (list == null)
                    {
                        list = NewList(singleton.GetType());
                        if (list != null) SetMember(instance, "m_fallbackFontAssets", list);
                    }
                    if (list != null) SetStaticMember(settingsType, "fallbackFontAssets", list);
                }
            }
            if (list == null) return false;
            return AddUnique(list, singleton);
        }

        static bool EnsureAssetFallback(object asset, object singleton)
        {
            object list = GetMember(asset, "fallbackFontAssetTable");
            if (list == null)
            {
                list = NewList(singleton.GetType());
                if (list == null) return false;
                if (!SetMember(asset, "m_FallbackFontAssetTable", list)) SetMember(asset, "fallbackFontAssetTable", list);
            }
            return AddUnique(list, singleton);
        }

        static int RefreshTexts()
        {
            Type textType = FindType("TMPro.TMP_Text");
            if (textType == null) return 0;
            Array texts = ResourcesFindAll(textType);
            int count = 0;
            for (int i = 0; i < texts.Length; i++)
            {
                object text = texts.GetValue(i);
                try
                {
                    Invoke(FindMethod(text.GetType(), "SetAllDirty", new object[0]), text, new object[0]);
                    MethodInfo force = FindMethod(text.GetType(), "ForceMeshUpdate", new object[] { true, true });
                    object[] arguments = new object[] { true, true };
                    if (force == null)
                    {
                        force = FindMethod(text.GetType(), "ForceMeshUpdate", new object[0]);
                        arguments = new object[0];
                    }
                    Invoke(force, text, arguments);
                    count++;
                }
                catch (Exception ex) { Log("[PinHao] TMP text refresh failed: " + Describe(ex)); }
            }
            return count;
        }

        static int ApplyLegacyFonts(object font)
        {
            if (font == null) return 0;
            int count = 0;
            count += ApplyLegacyType("UnityEngine.UI.Text", font);
            count += ApplyLegacyType("UnityEngine.TextMesh", font);
            return count;
        }

        static int ApplyLegacyType(string typeName, object font)
        {
            Type type = FindType(typeName);
            if (type == null) return 0;
            Array items = ResourcesFindAll(type);
            int count = 0;
            for (int i = 0; i < items.Length; i++)
            {
                object item = items.GetValue(i);
                try
                {
                    object current = GetMember(item, "font");
                    bool replace = current == null;
                    if (!replace)
                    {
                        MethodInfo has = FindMethod(current.GetType(), "HasCharacter", new object[] { '中' });
                        if (has != null)
                        {
                            object result = Invoke(has, current, new object[] { '中' });
                            if (result is bool && !(bool)result) replace = true;
                        }
                    }
                    if (replace && SetMember(item, "font", font)) count++;
                }
                catch (Exception ex) { Log("[PinHao] legacy font switch failed: " + Describe(ex)); }
            }
            return count;
        }

        static string FindExternalFontPath()
        {
            string dataPath = ApplicationDataPath();
            if (!String.IsNullOrEmpty(dataPath))
            {
                string found = CheckFontRoot(Path.Combine(dataPath, "PinHaoFont"));
                if (found != null) return found;
                try
                {
                    string parent = Path.GetDirectoryName(dataPath.TrimEnd(new char[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }));
                    if (!String.IsNullOrEmpty(parent))
                    {
                        found = CheckFontRoot(Path.Combine(parent, "PinHaoFont"));
                        if (found != null) return found;
                    }
                }
                catch (Exception ex) { Log("[PinHao] data-path font scan failed: " + Describe(ex)); }
            }
            try
            {
                string found = CheckFontRoot(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "PinHaoFont"));
                if (found != null) return found;
            }
            catch (Exception ex) { Log("[PinHao] application font scan failed: " + Describe(ex)); }
            try
            {
                string found = CheckFontRoot(Path.Combine(Directory.GetCurrentDirectory(), "PinHaoFont"));
                if (found != null) return found;
            }
            catch (Exception ex) { Log("[PinHao] working-directory font scan failed: " + Describe(ex)); }
            return null;
        }

        static string CheckFontRoot(string root)
        {
            if (String.IsNullOrEmpty(root)) return null;
            for (int i = 0; i < FontFileNames.Length; i++)
            {
                try
                {
                    string path = Path.Combine(root, FontFileNames[i]);
                    if (File.Exists(path)) return path;
                }
                catch (Exception ex) { Log("[PinHao] font path check failed: " + Describe(ex)); }
            }
            return null;
        }

        static string ApplicationDataPath()
        {
            try
            {
                Type application = FindType("UnityEngine.Application");
                object value = GetStaticMember(application, "dataPath");
                return value as string;
            }
            catch (Exception ex) { Log("[PinHao] Application.dataPath lookup failed: " + Describe(ex)); return null; }
        }

        static string FindOsFontPath()
        {
            Type fontType = FindType("UnityEngine.Font");
            if (fontType != null)
            {
                MethodInfo method = FindStaticMethod(fontType, "GetPathsToOSFonts", 0);
                object value = Invoke(method, null, new object[0]);
                Array paths = value as Array;
                if (paths != null)
                {
                    for (int i = 0; i < paths.Length; i++)
                    {
                        string match = MatchOsFont(paths.GetValue(i) as string);
                        if (match != null) return match;
                    }
                }
            }
            try
            {
                string windows = Environment.GetEnvironmentVariable("WINDIR");
                if (String.IsNullOrEmpty(windows)) windows = "C:\\Windows";
                string folder = Path.Combine(windows, "Fonts");
                for (int i = 0; i < OsFontFileNames.Length; i++)
                {
                    string path = Path.Combine(folder, OsFontFileNames[i]);
                    if (File.Exists(path)) return path;
                }
            }
            catch (Exception ex) { Log("[PinHao] OS font folder scan failed: " + Describe(ex)); }
            return null;
        }

        static string MatchOsFont(string path)
        {
            if (String.IsNullOrEmpty(path)) return null;
            try
            {
                string name = Path.GetFileName(path);
                if (String.IsNullOrEmpty(name)) return null;
                name = name.ToLowerInvariant();
                for (int i = 0; i < OsFontFileNames.Length; i++)
                {
                    if (name == OsFontFileNames[i] || name.StartsWith(OsFontFileNames[i])) return path;
                }
            }
            catch (Exception ex) { Log("[PinHao] OS font path match failed: " + Describe(ex)); }
            return null;
        }

        static object CreateDynamicOsFont()
        {
            Type fontType = FindType("UnityEngine.Font");
            if (fontType == null) return null;
            MethodInfo method = FindStaticMethod(fontType, "CreateDynamicFontFromOSFont", new Type[] { typeof(string[]), typeof(int) });
            if (method != null) return Invoke(method, null, new object[] { OsFontFamilyNames, 16 });
            method = FindStaticMethod(fontType, "CreateDynamicFontFromOSFont", new Type[] { typeof(string), typeof(int) });
            if (method != null) return Invoke(method, null, new object[] { OsFontFamilyNames[0], 16 });
            return null;
        }

        static object CreateUnityFont(string path)
        {
            Type fontType = FindType("UnityEngine.Font");
            if (fontType == null) return null;
            try { return Activator.CreateInstance(fontType, new object[] { path }); }
            catch (Exception ex) { Log("[PinHao] UnityEngine.Font path load failed: " + Describe(ex)); return null; }
        }

        static void RegisterSceneHook()
        {
            if (_sceneHookTried) return;
            _sceneHookTried = true;
            Type managerType = FindType("UnityEngine.SceneManagement.SceneManager");
            if (managerType == null) return;
            EventInfo sceneEvent = managerType.GetEvent("sceneLoaded", BindingFlags.Public | BindingFlags.Static);
            if (sceneEvent == null) return;
            MethodInfo handler = typeof(GeneratedFontFallback).GetMethod("PinhaoSceneLoaded", BindingFlags.Public | BindingFlags.Static);
            if (handler == null) { Log("[PinHao] scene-loaded handler is missing"); return; }
            try
            {
                Delegate callback = Delegate.CreateDelegate(sceneEvent.EventHandlerType, handler);
                sceneEvent.AddEventHandler(null, callback);
            }
            catch (Exception ex) { Log("[PinHao] scene-loaded hook failed: " + Describe(ex)); }
        }

        static void Log(string message)
        {
            try
            {
                Type debug = FindType("UnityEngine.Debug");
                if (debug != null)
                {
                    MethodInfo log = FindStaticMethod(debug, "Log", new Type[] { typeof(object) });
                    if (log != null)
                    {
                        log.Invoke(null, new object[] { message });
                        return;
                    }
                }
            }
            catch (Exception ex) { Console.WriteLine("[PinHao] log failed: " + Describe(ex)); }
            try { Console.WriteLine(message); }
            catch (Exception) { }
        }

        static string Describe(Exception ex)
        {
            if (ex == null) return "unknown";
            try
            {
                if (ex.InnerException != null) return ex.GetType().Name + ": " + ex.Message + " <- " + ex.InnerException.GetType().Name + ": " + ex.InnerException.Message;
                return ex.GetType().Name + ": " + ex.Message;
            }
            catch (Exception) { return "exception"; }
        }

        static Type FindType(string fullName)
        {
            if (String.IsNullOrEmpty(fullName)) return null;
            try
            {
                Type direct = Type.GetType(fullName);
                if (direct != null) return direct;
            }
            catch (Exception) { }
            Assembly[] assemblies = AppDomain.CurrentDomain.GetAssemblies();
            for (int i = 0; i < assemblies.Length; i++)
            {
                try
                {
                    Type[] types = assemblies[i].GetTypes();
                    for (int j = 0; j < types.Length; j++)
                    {
                        if (types[j].FullName == fullName) return types[j];
                    }
                }
                catch (Exception) { }
            }
            return null;
        }

        static object GetStaticMember(Type type, string name)
        {
            if (type == null) return null;
            PropertyInfo property = FindProperty(type, name);
            if (property != null)
            {
                MethodInfo getter = property.GetGetMethod(true);
                if (getter != null && getter.IsStatic)
                {
                    try { return property.GetValue(null, null); }
                    catch (Exception ex) { Log("[PinHao] static property read failed " + name + ": " + Describe(ex)); }
                }
            }
            FieldInfo field = FindField(type, name);
            if (field != null && field.IsStatic)
            {
                try { return field.GetValue(null); }
                catch (Exception ex) { Log("[PinHao] static field read failed " + name + ": " + Describe(ex)); }
            }
            return null;
        }

        static bool SetStaticMember(Type type, string name, object value)
        {
            if (type == null) return false;
            PropertyInfo property = FindProperty(type, name);
            if (property != null)
            {
                MethodInfo setter = property.GetSetMethod(true);
                if (setter != null && setter.IsStatic)
                {
                    try { property.SetValue(null, value, null); return true; }
                    catch (Exception ex) { Log("[PinHao] static property write failed " + name + ": " + Describe(ex)); }
                }
            }
            FieldInfo field = FindField(type, name);
            if (field != null && field.IsStatic)
            {
                try { field.SetValue(null, value); return true; }
                catch (Exception ex) { Log("[PinHao] static field write failed " + name + ": " + Describe(ex)); }
            }
            return false;
        }

        static object GetMember(object target, string name)
        {
            if (target == null) return null;
            Type type = target.GetType();
            PropertyInfo property = FindProperty(type, name);
            if (property != null)
            {
                try { return property.GetValue(target, null); }
                catch (Exception ex) { Log("[PinHao] property read failed " + name + ": " + Describe(ex)); }
            }
            FieldInfo field = FindField(type, name);
            if (field != null)
            {
                try { return field.GetValue(target); }
                catch (Exception ex) { Log("[PinHao] field read failed " + name + ": " + Describe(ex)); }
            }
            return null;
        }

        static bool SetMember(object target, string name, object value)
        {
            if (target == null) return false;
            Type type = target.GetType();
            PropertyInfo property = FindProperty(type, name);
            if (property != null)
            {
                MethodInfo setter = property.GetSetMethod(true);
                if (setter != null)
                {
                    try { property.SetValue(target, value, null); return true; }
                    catch (Exception ex) { Log("[PinHao] property write failed " + name + ": " + Describe(ex)); }
                }
            }
            FieldInfo field = FindField(type, name);
            if (field != null)
            {
                try { field.SetValue(target, value); return true; }
                catch (Exception ex) { Log("[PinHao] field write failed " + name + ": " + Describe(ex)); }
            }
            return false;
        }

        static Type MemberType(object target, string name)
        {
            if (target == null) return null;
            Type type = target.GetType();
            PropertyInfo property = FindProperty(type, name);
            if (property != null) return property.PropertyType;
            FieldInfo field = FindField(type, name);
            return field == null ? null : field.FieldType;
        }

        static PropertyInfo FindProperty(Type type, string name)
        {
            while (type != null)
            {
                PropertyInfo[] properties = type.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static);
                for (int i = 0; i < properties.Length; i++)
                {
                    if (properties[i].Name == name) return properties[i];
                }
                type = type.BaseType;
            }
            return null;
        }

        static FieldInfo FindField(Type type, string name)
        {
            while (type != null)
            {
                FieldInfo[] fields = type.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static);
                for (int i = 0; i < fields.Length; i++)
                {
                    if (fields[i].Name == name) return fields[i];
                }
                type = type.BaseType;
            }
            return null;
        }

        static MethodInfo FindMethod(Type type, string name, object[] arguments)
        {
            if (type == null) return null;
            MethodInfo[] methods = type.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static);
            for (int i = 0; i < methods.Length; i++)
            {
                if (methods[i].Name != name) continue;
                ParameterInfo[] parameters = methods[i].GetParameters();
                if (parameters.Length != arguments.Length) continue;
                bool match = true;
                for (int j = 0; j < parameters.Length; j++)
                {
                    if (arguments[j] == null)
                    {
                        if (parameters[j].ParameterType.IsValueType) { match = false; break; }
                    }
                    else if (!parameters[j].ParameterType.IsAssignableFrom(arguments[j].GetType())) { match = false; break; }
                }
                if (match) return methods[i];
            }
            return null;
        }

        static MethodInfo FindStaticMethod(Type type, string name, int count)
        {
            if (type == null) return null;
            MethodInfo[] methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static);
            for (int i = 0; i < methods.Length; i++)
            {
                if (methods[i].Name == name && methods[i].GetParameters().Length == count) return methods[i];
            }
            return null;
        }

        static MethodInfo FindStaticMethod(Type type, string name, Type[] types)
        {
            if (type == null) return null;
            MethodInfo[] methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static);
            for (int i = 0; i < methods.Length; i++)
            {
                if (methods[i].Name != name) continue;
                ParameterInfo[] parameters = methods[i].GetParameters();
                if (parameters.Length != types.Length) continue;
                bool match = true;
                for (int j = 0; j < types.Length; j++)
                {
                    if (parameters[j].ParameterType != types[j]) { match = false; break; }
                }
                if (match) return methods[i];
            }
            return null;
        }

        static object EnumValue(Type enumType, string name)
        {
            if (enumType == null || !enumType.IsEnum) return null;
            try
            {
                FieldInfo field = enumType.GetField(name, BindingFlags.Public | BindingFlags.Static);
                return field == null ? null : field.GetValue(null);
            }
            catch (Exception ex) { Log("[PinHao] enum lookup failed " + name + ": " + Describe(ex)); return null; }
        }

        static object Invoke(MethodInfo method, object target, object[] arguments)
        {
            if (method == null) return null;
            try { return method.Invoke(target, arguments); }
            catch (Exception ex) { Log("[PinHao] reflection call failed " + method.Name + ": " + Describe(ex)); return null; }
        }

        static void SetHideFlags(object target)
        {
            if (target == null) return;
            try
            {
                Type type = target.GetType();
                PropertyInfo property = FindProperty(type, "hideFlags");
                if (property != null)
                {
                    MethodInfo getter = property.GetGetMethod(true);
                    MethodInfo setter = property.GetSetMethod(true);
                    if (getter != null && setter != null)
                    {
                        object current = property.GetValue(target, null);
                        int flags = current == null ? 0 : Convert.ToInt32(current);
                        object value = property.PropertyType.IsEnum ? Enum.ToObject(property.PropertyType, flags | DontUnloadUnusedAsset) : (object)(flags | DontUnloadUnusedAsset);
                        property.SetValue(target, value, null);
                        return;
                    }
                }
                FieldInfo field = FindField(type, "hideFlags");
                if (field != null)
                {
                    object current = field.GetValue(target);
                    int flags = current == null ? 0 : Convert.ToInt32(current);
                    object value = field.FieldType.IsEnum ? Enum.ToObject(field.FieldType, flags | DontUnloadUnusedAsset) : (object)(flags | DontUnloadUnusedAsset);
                    field.SetValue(target, value);
                }
            }
            catch (Exception ex) { Log("[PinHao] hide flags update failed: " + Describe(ex)); }
        }

        static Array ResourcesFindAll(Type type)
        {
            if (type == null) return new object[0];
            try
            {
                Type resources = FindType("UnityEngine.Resources");
                if (resources == null) return new object[0];
                MethodInfo method = FindStaticMethod(resources, "FindObjectsOfTypeAll", new Type[] { typeof(Type) });
                object value = Invoke(method, null, new object[] { type });
                Array found = value as Array;
                return found == null ? new object[0] : found;
            }
            catch (Exception ex) { Log("[PinHao] Resources lookup failed: " + Describe(ex)); }
            return new object[0];
        }

        static object NewList(Type element)
        {
            try
            {
                Type listType = typeof(List<>).MakeGenericType(new Type[] { element });
                return Activator.CreateInstance(listType);
            }
            catch (Exception ex) { Log("[PinHao] font fallback list creation failed: " + Describe(ex)); return null; }
        }

        static bool AddUnique(object list, object item)
        {
            IList items = list as IList;
            if (items == null || item == null) return false;
            if (items.Contains(item)) return false;
            items.Add(item);
            return true;
        }
    }
}
