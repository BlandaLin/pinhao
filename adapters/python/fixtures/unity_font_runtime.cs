using System;

namespace UnityEngine
{
    public enum RuntimeInitializeLoadType { AfterSceneLoad = 0, BeforeSceneLoad = 1 }

    [AttributeUsage(AttributeTargets.Method)]
    public sealed class RuntimeInitializeOnLoadMethodAttribute : Attribute
    {
        public RuntimeInitializeOnLoadMethodAttribute() { }
        public RuntimeInitializeOnLoadMethodAttribute(RuntimeInitializeLoadType type) { }
    }

    public enum HideFlags { None = 0, DontUnloadUnusedAsset = 32 }

    public class Object
    {
        public HideFlags hideFlags { get; set; }
        public Material material { get; set; }
        public Texture atlasTexture { get; set; }
        public Texture[] atlasTextures { get; set; }
    }

    public class Material
    {
        public Shader shader { get; set; }
    }

    public class Shader { }

    public class Texture { }

    public static class Debug
    {
        public static void Log(object message) { }
    }

    public static class Application
    {
        public static string dataPath { get { return ""; } }
    }

    public static class Resources
    {
        public static Object[] FindObjectsOfTypeAll(Type type) { return new Object[0]; }
    }
}

namespace UnityEngine.Events
{
    public delegate void UnityAction<T0, T1>(T0 arg0, T1 arg1);
}

namespace UnityEngine.SceneManagement
{
    public struct Scene { public string name; }
    public enum LoadSceneMode { Single = 0, Additive = 1 }

    public static class SceneManager
    {
        public static event UnityEngine.Events.UnityAction<Scene, LoadSceneMode> sceneLoaded;

        public static void Raise()
        {
            UnityEngine.Events.UnityAction<Scene, LoadSceneMode> handler = sceneLoaded;
            if (handler != null) handler(new Scene(), LoadSceneMode.Single);
        }
    }
}
